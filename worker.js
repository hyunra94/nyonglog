export default {
  async fetch(request, env) {
    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type,x-paper-log-key",
      "Content-Type": "application/json; charset=utf-8",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    try {
      const url = new URL(request.url);
      const clientKey = request.headers.get("x-paper-log-key");

      if (clientKey !== env.SECRET_KEY) {
        return json({ ok: false, error: "Unauthorized" }, 401, cors);
      }

      // ── 캘린더 / Notion 엔드포인트 ──────────────────────────────────

      if (url.pathname === "/api/projects" && request.method === "GET") {
        const projects = await getProjects(env);
        return json({ ok: true, projects }, 200, cors);
      }

      if (url.pathname === "/api/calendar" && request.method === "GET") {
        const schedules = await getSchedules(request, env);
        return json({ ok: true, schedules }, 200, cors);
      }

      if (url.pathname === "/api/schedule" && request.method === "POST") {
        const result = await createSchedule(request, env);
        return json({ ok: true, page: result }, 200, cors);
      }

      if (url.pathname === "/api/schedule" && request.method === "PATCH") {
        const result = await updateSchedule(request, env);
        return json({ ok: true, page: result }, 200, cors);
      }

      if (url.pathname === "/api/schedule" && request.method === "DELETE") {
        const result = await deleteSchedule(request, env);
        return json({ ok: true, page: result }, 200, cors);
      }

      // ── 가계부 / D1 엔드포인트 ──────────────────────────────────────

      if (url.pathname === "/api/money/init" && request.method === "GET") {
        await initMoneyTable(env);
        return json({ ok: true, message: "테이블 생성 완료" }, 200, cors);
      }

      if (url.pathname === "/api/money" && request.method === "GET") {
        const records = await getMoneyRecords(request, env);
        return json({ ok: true, records }, 200, cors);
      }

      if (url.pathname === "/api/money" && request.method === "POST") {
        const id = await createMoneyRecord(request, env);
        return json({ ok: true, id }, 200, cors);
      }

      // PATCH /api/money/:id
      const patchMoneyMatch = url.pathname.match(/^\/api\/money\/([^/]+)$/);
      if (patchMoneyMatch && request.method === "PATCH") {
        await updateMoneyRecord(patchMoneyMatch[1], request, env);
        return json({ ok: true }, 200, cors);
      }

      // DELETE /api/money/:id
      const deleteMoneyMatch = url.pathname.match(/^\/api\/money\/([^/]+)$/);
      if (deleteMoneyMatch && request.method === "DELETE") {
        await deleteMoneyRecord(deleteMoneyMatch[1], env);
        return json({ ok: true }, 200, cors);
      }

      // ── 푸시 알림 (Web Push) ───────────────────────────────────────

      if (url.pathname === "/api/push/config" && request.method === "GET") {
        return json({ ok: true, publicKey: env.VAPID_PUBLIC_KEY || "", enabled: pushReady(env) }, 200, cors);
      }

      if (url.pathname === "/api/push/subscribe" && request.method === "POST") {
        const result = await savePushSubscription(request, env);
        return json({ ok: true, ...result }, 200, cors);
      }

      if (url.pathname === "/api/push/unsubscribe" && request.method === "POST") {
        const result = await removePushSubscription(request, env);
        return json({ ok: true, ...result }, 200, cors);
      }

      if (url.pathname === "/api/push/test" && request.method === "POST") {
        const result = await sendPushTest(request, env);
        return json({ ok: true, ...result }, 200, cors);
      }

      return json({ ok: false, error: "Not found", path: url.pathname }, 404, cors);

    } catch (err) {
      return json({
        ok: false,
        error: "Worker crashed",
        message: err.message,
        stack: err.stack,
      }, 500, cors);
    }
  },

  // Cron Trigger(5분마다)가 부르는 곳: 일정 알림을 보낸다.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runPushCron(env));
  }
};

function json(data, status, cors) {
  return new Response(JSON.stringify(data), { status, headers: cors });
}

/* =========================
   Notion 공통
========================= */

const NOTION_VERSION = "2025-09-03";

async function notionQuery(env, dataSourceId, body = {}) {
  if (!dataSourceId) throw new Error("Notion data source ID is missing");

  const results = [];
  let hasMore = true;
  let startCursor = undefined;

  while (hasMore) {
    const queryBody = { page_size: 100, ...body };
    if (startCursor) queryBody.start_cursor = startCursor;

    const res = await fetch(`https://api.notion.com/v1/data_sources/${dataSourceId}/query`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${env.NOTION_TOKEN}`,
        "Notion-Version": NOTION_VERSION,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(queryBody),
    });

    const text = await res.text();
    if (!res.ok) throw new Error(`Notion query failed ${res.status}: ${text}`);

    const data = JSON.parse(text);
    results.push(...(data.results || []));
    hasMore = Boolean(data.has_more);
    startCursor = data.next_cursor;
  }

  return { results };
}

async function notionCreatePage(env, dataSourceId, properties) {
  const payload = {
    parent: { type: "data_source_id", data_source_id: dataSourceId },
    properties,
  };

  const res = await fetch("https://api.notion.com/v1/pages", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${env.NOTION_TOKEN}`,
      "Notion-Version": NOTION_VERSION,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  const text = await res.text();
  if (!res.ok) throw new Error(`Notion page create failed ${res.status}: ${text}`);
  return JSON.parse(text);
}

async function notionUpdatePage(env, pageId, properties) {
  const res = await fetch(`https://api.notion.com/v1/pages/${pageId}`, {
    method: "PATCH",
    headers: {
      "Authorization": `Bearer ${env.NOTION_TOKEN}`,
      "Notion-Version": NOTION_VERSION,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ properties }),
  });

  const text = await res.text();
  if (!res.ok) throw new Error(`Notion page update failed ${res.status}: ${text}`);
  return JSON.parse(text);
}

async function notionArchivePage(env, pageId) {
  const res = await fetch(`https://api.notion.com/v1/pages/${pageId}`, {
    method: "PATCH",
    headers: {
      "Authorization": `Bearer ${env.NOTION_TOKEN}`,
      "Notion-Version": NOTION_VERSION,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ archived: true }),
  });

  const text = await res.text();
  if (!res.ok) throw new Error(`Notion page archive failed ${res.status}: ${text}`);
  return JSON.parse(text);
}

/* =========================
   속성명 설정
========================= */

function scheduleProps(env) {
  return {
    title: env.SCHEDULE_TITLE_PROP || "제목",
    date: env.SCHEDULE_DATE_PROP || "날짜",
    category: env.SCHEDULE_CATEGORY_PROP || "카테고리",
    cancel: env.SCHEDULE_CANCEL_PROP || "취소",
    project: env.SCHEDULE_PROJECT_PROP || "프로젝트",
    memo: env.SCHEDULE_MEMO_PROP || "개인 메모",
  };
}

function projectProps(env) {
  return {
    title: env.PROJECT_TITLE_PROP || "프로젝트 이름",
  };
}

/* =========================
   날짜 처리
========================= */

function makeDateRangeFilter(propertyName, from, to) {
  const filters = [];
  if (from) filters.push({ property: propertyName, date: { on_or_after: from } });
  if (to) filters.push({ property: propertyName, date: { on_or_before: to } });
  if (!filters.length) return null;
  if (filters.length === 1) return filters[0];
  return { and: filters };
}

function readDateRange(props, propName) {
  const prop = props?.[propName];
  const start = prop?.date?.start || "";
  const end = prop?.date?.end || "";
  const startInfo = splitNotionDate(start);
  const endInfo = splitNotionDate(end || start);
  return {
    date: startInfo.date,
    time: startInfo.time,
    endDate: endInfo.date,
  };
}

function splitNotionDate(value) {
  if (!value) return { date: "", time: "" };
  if (!value.includes("T")) return { date: value, time: "" };
  return { date: value.slice(0, 10), time: value.slice(11, 16) };
}

function notionDatePayload(body) {
  const start = body.time ? `${body.date}T${body.time}:00+09:00` : body.date;
  const end = body.endDate
    ? (body.time ? `${body.endDate}T23:59:00+09:00` : body.endDate)
    : undefined;
  return end ? { start, end } : { start };
}

function toDate(dateText) {
  if (!dateText) return null;
  const d = new Date(`${dateText}T00:00:00`);
  return Number.isNaN(d.getTime()) ? null : d;
}

function dateKey(date) {
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}

function expandDateRange(item, from, to) {
  if (!item.date) return [];
  const start = toDate(item.date);
  const end = toDate(item.endDate || item.date);
  if (!start || !end) return [];
  const fromDate = from ? toDate(from) : null;
  const toDateObj = to ? toDate(to) : null;
  const result = [];
  const maxDays = 370;
  let count = 0;
  for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
    count += 1;
    if (count > maxDays) break;
    if (fromDate && d < fromDate) continue;
    if (toDateObj && d > toDateObj) continue;
    const currentKey = dateKey(d);
    result.push({
      ...item,
      date: currentKey,
      occurrenceKey: `${item.id}_${currentKey}`,
    });
  }
  return result;
}

function uniqueByOccurrence(items) {
  const seen = new Set();
  return items.filter(item => {
    const k = item.occurrenceKey || `${item.id}_${item.date}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/* =========================
   속성 읽기 헬퍼
========================= */

function readTitle(props, propName) {
  const prop = props?.[propName];
  if (prop?.title) return prop.title.map(t => t.plain_text).join("").trim();
  for (const value of Object.values(props || {})) {
    if (value?.type === "title") return value.title.map(t => t.plain_text).join("").trim();
  }
  return "";
}

function readCheckbox(props, propName) {
  const prop = props?.[propName];
  if (!prop || prop.type !== "checkbox") return false;
  return Boolean(prop.checkbox);
}

function readSelect(props, propName) {
  const prop = props?.[propName];
  if (!prop) return "";
  if (prop.type === "select") return prop.select?.name || "";
  if (prop.type === "multi_select") return (prop.multi_select || []).map(x => x.name).join(", ");
  return "";
}

function readMultiSelect(props, propName) {
  return (props?.[propName]?.multi_select || []).map(x => x.name);
}

function readRelationIds(props, propName) {
  return (props?.[propName]?.relation || []).map(x => x.id);
}

function relationValue(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value.filter(Boolean).map(id => ({ id }));
  return [{ id: value }];
}

/* =========================
   프로젝트 DB
========================= */

async function getProjects(env) {
  if (!env.NOTION_PROJECT_DB) return [];
  const p = projectProps(env);
  const notionData = await notionQuery(env, env.NOTION_PROJECT_DB, {
    sorts: [{ property: p.title, direction: "ascending" }],
  });
  return notionData.results.map(page => ({
    id: page.id,
    title: readTitle(page.properties || {}, p.title) || "이름 없음",
  }));
}

/* =========================
   일정 DB
========================= */

async function getSchedules(request, env) {
  const url = new URL(request.url);
  const from = url.searchParams.get("from");
  const to = url.searchParams.get("to");
  const includeCanceled = url.searchParams.get("includeCanceled") === "true";
  const p = scheduleProps(env);

  const filter = makeDateRangeFilter(p.date, from, to);
  const body = { sorts: [{ property: p.date, direction: "ascending" }] };
  if (filter) body.filter = filter;

  const notionData = await notionQuery(env, env.NOTION_SCHEDULE_DB, body);

  const items = notionData.results
    .map(page => {
      const props = page.properties || {};
      const dateInfo = readDateRange(props, p.date);
      const canceled = readCheckbox(props, p.cancel);
      return {
        id: page.id,
        url: page.url,
        title: readTitle(props, p.title) || "제목 없음",
        date: dateInfo.date,
        originalDate: dateInfo.date,
        time: dateInfo.time,
        endDate: dateInfo.endDate,
        category: readSelect(props, p.category),
        canceled,
        memoTags: readMultiSelect(props, p.memo),
        projectIds: readRelationIds(props, p.project),
      };
    })
    .filter(item => includeCanceled || !item.canceled);

  return uniqueByOccurrence(items.flatMap(item => expandDateRange(item, from, to)));
}

async function createSchedule(request, env) {
  const body = await request.json();
  const p = scheduleProps(env);

  if (!body.title) throw new Error("title is required");
  if (!body.date) throw new Error("date is required");

  const properties = {
    [p.title]: { title: [{ text: { content: body.title } }] },
    [p.date]: { date: notionDatePayload(body) },
  };

  if (body.category) properties[p.category] = { select: { name: body.category } };

  const projectIds = relationValue(body.projectPageIds || body.projectPageId);
  if (projectIds.length) properties[p.project] = { relation: projectIds };

  if (Array.isArray(body.memoTags) && body.memoTags.length) {
    properties[p.memo] = { multi_select: body.memoTags.map(name => ({ name })) };
  }

  return notionCreatePage(env, env.NOTION_SCHEDULE_DB, properties);
}

async function updateSchedule(request, env) {
  const body = await request.json();
  const p = scheduleProps(env);

  if (!body.id) throw new Error("schedule page id is required");

  const properties = {};

  if (body.title !== undefined) {
    properties[p.title] = { title: [{ text: { content: body.title || "제목 없음" } }] };
  }
  if (body.date) properties[p.date] = { date: notionDatePayload(body) };
  if (body.category !== undefined) {
    properties[p.category] = body.category ? { select: { name: body.category } } : { select: null };
  }
  if (body.memoTags !== undefined) {
    properties[p.memo] = {
      multi_select: Array.isArray(body.memoTags)
        ? body.memoTags.filter(Boolean).map(name => ({ name }))
        : [],
    };
  }
  if (body.projectPageIds !== undefined || body.projectPageId !== undefined) {
    properties[p.project] = { relation: relationValue(body.projectPageIds || body.projectPageId) };
  }

  return notionUpdatePage(env, body.id, properties);
}

async function deleteSchedule(request, env) {
  const body = await request.json();
  if (!body.id) throw new Error("schedule page id is required");
  return notionArchivePage(env, body.id);
}

/* =========================
   가계부 D1
========================= */

async function initMoneyTable(env) {
  await env.NYONG_MONEY_DB.exec(`
    CREATE TABLE IF NOT EXISTS money_records (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      amount REAL NOT NULL,
      date TEXT NOT NULL,
      category TEXT DEFAULT '',
      memo TEXT DEFAULT '',
      payment TEXT DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_money_date ON money_records(date);
  `);
}

async function getMoneyRecords(request, env) {
  const url = new URL(request.url);
  const month = url.searchParams.get("month") || "";
  const fallback = new Date();
  const raw = month || `${fallback.getFullYear()}-${String(fallback.getMonth() + 1).padStart(2, "0")}`;
  const [y, m] = raw.split("-").map(Number);
  const from = `${y}-${String(m).padStart(2, "0")}-01`;
  const lastDay = new Date(y, m, 0).getDate();
  const to = `${y}-${String(m).padStart(2, "0")}-${String(lastDay).padStart(2, "0")}`;

  const result = await env.NYONG_MONEY_DB.prepare(
    "SELECT * FROM money_records WHERE date >= ?1 AND date <= ?2 ORDER BY date ASC, created_at ASC"
  ).bind(from, to).all();

  return result.results || [];
}

async function createMoneyRecord(request, env) {
  const body = await request.json();

  if (!body.type) throw new Error("type is required");
  if (!body.title) throw new Error("title is required");
  if (body.amount === undefined) throw new Error("amount is required");
  if (!body.date) throw new Error("date is required");

  const id = crypto.randomUUID();
  const created_at = new Date().toISOString();

  await env.NYONG_MONEY_DB.prepare(
    `INSERT INTO money_records (id, type, title, amount, date, category, memo, payment, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`
  ).bind(
    id,
    body.type,
    body.title,
    Number(body.amount),
    body.date,
    body.category || "",
    body.memo || "",
    body.payment || "",
    created_at
  ).run();

  return id;
}

async function updateMoneyRecord(id, request, env) {
  const body = await request.json();

  const setClauses = [];
  const values = [];
  let idx = 1;

  if (body.type !== undefined) { setClauses.push(`type = ?${idx++}`); values.push(body.type); }
  if (body.title !== undefined) { setClauses.push(`title = ?${idx++}`); values.push(body.title); }
  if (body.amount !== undefined) { setClauses.push(`amount = ?${idx++}`); values.push(Number(body.amount)); }
  if (body.date !== undefined) { setClauses.push(`date = ?${idx++}`); values.push(body.date); }
  if (body.category !== undefined) { setClauses.push(`category = ?${idx++}`); values.push(body.category); }
  if (body.memo !== undefined) { setClauses.push(`memo = ?${idx++}`); values.push(body.memo); }
  if (body.payment !== undefined) { setClauses.push(`payment = ?${idx++}`); values.push(body.payment); }

  if (!setClauses.length) return;

  values.push(id);
  const sql = `UPDATE money_records SET ${setClauses.join(", ")} WHERE id = ?${idx}`;

  await env.NYONG_MONEY_DB.prepare(sql).bind(...values).run();
}

async function deleteMoneyRecord(id, env) {
  await env.NYONG_MONEY_DB.prepare("DELETE FROM money_records WHERE id = ?1").bind(id).run();
}

/*
wrangler.toml 예시:
name = "nyong-log"
main = "worker.js"
compatibility_date = "2024-01-01"

[vars]
SECRET_KEY = "your-secret-key"
NOTION_TOKEN = "secret_xxx"
NOTION_SCHEDULE_DB = "32자리-db-id"
NOTION_PROJECT_DB = "32자리-db-id"

[[d1_databases]]
binding = "NYONG_MONEY_DB"
database_name = "nyong-money"
database_id = "your-d1-database-id"
*/

// 일정 알림(푸시)용 설정 — 없으면 알림 기능만 꺼지고 나머지는 그대로 동작한다.
// wrangler.toml에 추가:
//   [[kv_namespaces]]
//   binding = "PUSH_KV"
//   id = "your-kv-namespace-id"
//
//   [triggers]
//   crons = ["*/5 * * * *"]
//
// 변수: VAPID_PUBLIC_KEY, (선택) VAPID_SUBJECT / Secret: VAPID_PRIVATE_KEY


/* =========================
   일정 알림 (Web Push + Cron)
   - 구독 기기 목록과 발송 기록은 PUSH_KV에 저장한다.
   - Cron(5분마다)이 한국 시간 기준으로 보낸다.
     · 시간이 정해진 일정: 1시간 전
     · 매일 21시: 내일 일정 묶음
   - 필요한 설정: PUSH_KV(KV 바인딩), VAPID_PUBLIC_KEY(변수), VAPID_PRIVATE_KEY(Secret)
     선택: VAPID_SUBJECT(예: mailto:주소 또는 앱 주소)
========================= */

const PUSH_SUBS_KEY = "push:subs";
const PUSH_SENT_TTL = 60 * 60 * 24 * 3;
const REMINDER_LEAD_MINUTES = 60;
const EVENING_SUMMARY_HOUR = 21;

function pushReady(env) {
  return Boolean(env.PUSH_KV && env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY);
}

async function loadPushSubs(env) {
  if (!env.PUSH_KV) return [];
  const raw = await env.PUSH_KV.get(PUSH_SUBS_KEY);
  if (!raw) return [];
  try { return JSON.parse(raw) || []; } catch { return []; }
}

async function savePushSubs(env, subs) {
  await env.PUSH_KV.put(PUSH_SUBS_KEY, JSON.stringify(subs));
}

async function savePushSubscription(request, env) {
  if (!env.PUSH_KV) throw new Error("PUSH_KV binding is missing");
  const body = await request.json();
  const sub = body.subscription || {};
  if (!sub.endpoint || !sub.keys?.p256dh || !sub.keys?.auth) throw new Error("invalid subscription");

  const subs = (await loadPushSubs(env)).filter(s => s.endpoint !== sub.endpoint);
  subs.push({
    endpoint: sub.endpoint,
    keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
    label: String(body.label || "").slice(0, 40),
    createdAt: new Date().toISOString(),
  });
  await savePushSubs(env, subs);
  return { count: subs.length };
}

async function removePushSubscription(request, env) {
  if (!env.PUSH_KV) throw new Error("PUSH_KV binding is missing");
  const body = await request.json();
  const subs = await loadPushSubs(env);
  const next = subs.filter(s => s.endpoint !== body.endpoint);
  if (next.length !== subs.length) await savePushSubs(env, next);
  return { count: next.length };
}

async function sendPushTest(request, env) {
  if (!pushReady(env)) throw new Error("Worker에 알림 설정(PUSH_KV/VAPID 키)이 없습니다");
  const body = await request.json().catch(() => ({}));
  const subs = (await loadPushSubs(env)).filter(s => !body.endpoint || s.endpoint === body.endpoint);
  if (!subs.length) throw new Error("등록된 알림 기기가 없습니다");
  return sendPushToSubs(env, subs, {
    title: "Nyong Log 알림 테스트",
    body: "알림이 잘 도착했어요 🔔",
    tag: "nyonglog-test",
    url: "./",
  });
}

async function sendPushToAll(env, payload) {
  const subs = await loadPushSubs(env);
  if (!subs.length) return { sent: 0, failed: 0 };
  return sendPushToSubs(env, subs, payload);
}

async function sendPushToSubs(env, subs, payload) {
  const results = await Promise.all(subs.map(async sub => {
    try {
      const res = await sendWebPush(env, sub, JSON.stringify(payload));
      return { endpoint: sub.endpoint, status: res.status };
    } catch (err) {
      return { endpoint: sub.endpoint, status: 0, error: err.message };
    }
  }));

  // 만료된 구독(404/410)은 정리한다.
  const gone = new Set(results.filter(r => r.status === 404 || r.status === 410).map(r => r.endpoint));
  if (gone.size) {
    const all = await loadPushSubs(env);
    await savePushSubs(env, all.filter(s => !gone.has(s.endpoint)));
  }

  const sent = results.filter(r => r.status >= 200 && r.status < 300).length;
  return { sent, failed: results.length - sent, results };
}

/* ---- 예약 알림 ---- */

function kstNowParts() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date());
  const get = type => Number(parts.find(p => p.type === type)?.value);
  return { year: get("year"), month: get("month"), day: get("day"), hour: get("hour") % 24, minute: get("minute") };
}

function kstTodayKey() {
  const p = kstNowParts();
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

function addDaysKey(dateText, days) {
  const [y, m, d] = dateText.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

// 한국 시간 dateText+time을 "오늘 0시 기준 분"으로 바꾼다 (내일이면 +1440).
function kstMinutesFrom(todayKey, dateText, time) {
  const [h, mi] = time.split(":").map(Number);
  const dayDiff = Math.round((Date.parse(`${dateText}T00:00:00Z`) - Date.parse(`${todayKey}T00:00:00Z`)) / 86400000);
  return dayDiff * 1440 + h * 60 + mi;
}

async function markPushSent(env, key, ttl = PUSH_SENT_TTL) {
  if (await env.PUSH_KV.get(key)) return false;
  await env.PUSH_KV.put(key, "1", { expirationTtl: ttl });
  return true;
}

function internalRequest(path) {
  return new Request(`https://nyonglog.internal${path}`);
}

function scheduleDetailText(item) {
  const parts = [];
  if (item.category) parts.push(`[${item.category}]`);
  parts.push(item.title);
  const tags = (item.memoTags || []).filter(Boolean);
  if (tags.length) parts.push(`· ${tags.join(", ")}`);
  return parts.join(" ");
}

async function runPushCron(env) {
  if (!pushReady(env)) return;
  const subs = await loadPushSubs(env);
  if (!subs.length) return;

  const now = kstNowParts();
  const today = kstTodayKey();
  const tomorrow = addDaysKey(today, 1);
  const nowMin = now.hour * 60 + now.minute;
  const jobs = [pushUpcomingReminders(env, today, tomorrow, nowMin)];
  if (now.hour === EVENING_SUMMARY_HOUR) jobs.push(pushTomorrowSchedules(env, tomorrow));

  const results = await Promise.allSettled(jobs);
  results.filter(r => r.status === "rejected").forEach(r => console.error("push cron failed:", r.reason));
}

async function pushUpcomingReminders(env, today, tomorrow, nowMin) {
  const items = await getSchedules(internalRequest(`/api/calendar?from=${today}&to=${tomorrow}`), env);
  // 시간이 정해진 일정만, 여러 날 일정은 첫날에만 알린다 (취소된 일정은 getSchedules에서 이미 빠짐).
  const targets = items.filter(item => item.time && item.date === item.originalDate);

  for (const item of targets) {
    const diff = kstMinutesFrom(today, item.date, item.time) - nowMin;
    if (diff <= 0 || diff > REMINDER_LEAD_MINUTES) continue;
    if (!(await markPushSent(env, `sent:soon:${item.id}:${item.date}T${item.time}`))) continue;

    const when = diff >= 55 ? "1시간 후" : `${diff}분 후`;
    const kind = String(item.category || "").includes("약속") ? "약속" : "일정";
    await sendPushToAll(env, {
      title: `⏰ ${when} ${kind} · ${item.time}`,
      body: scheduleDetailText(item),
      tag: `soon-${item.id}`,
      url: `./?tab=calendar&date=${item.date}`,
    });
  }
}

async function pushTomorrowSchedules(env, tomorrow) {
  if (!(await markPushSent(env, `sent:eve:${tomorrow}`))) return;
  const items = await getSchedules(internalRequest(`/api/calendar?from=${tomorrow}&to=${tomorrow}`), env);
  const targets = items
    .filter(item => item.date === item.originalDate)
    .sort((a, b) => (a.time || "99:99").localeCompare(b.time || "99:99"));
  if (!targets.length) return;

  const lines = targets.slice(0, 8).map(item => `• ${item.time || "종일"} ${scheduleDetailText(item)}`);
  if (targets.length > 8) lines.push(`외 ${targets.length - 8}개`);
  await sendPushToAll(env, {
    title: `📅 내일 일정 ${targets.length}개`,
    body: lines.join("\n"),
    tag: `eve-${tomorrow}`,
    url: `./?tab=calendar&date=${tomorrow}`,
  });
}

/* ---- Web Push 암호화 (RFC 8291 aes128gcm) + VAPID (RFC 8292) ---- */

const textEnc = new TextEncoder();

function b64uEncode(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64uDecode(str) {
  const b64 = str.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(str.length / 4) * 4, "=");
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function concatBytes(...arrays) {
  const out = new Uint8Array(arrays.reduce((n, a) => n + a.length, 0));
  let offset = 0;
  for (const a of arrays) { out.set(a, offset); offset += a.length; }
  return out;
}

async function hmacSha256(key, data) {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, data));
}

async function vapidAuthorization(env, endpoint) {
  const header = b64uEncode(textEnc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64uEncode(textEnc.encode(JSON.stringify({
    aud: new URL(endpoint).origin,
    exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60,
    sub: env.VAPID_SUBJECT || "mailto:nyonglog@example.com",
  })));
  const unsigned = `${header}.${claims}`;

  const pub = b64uDecode(env.VAPID_PUBLIC_KEY);
  const key = await crypto.subtle.importKey("jwk", {
    kty: "EC",
    crv: "P-256",
    x: b64uEncode(pub.slice(1, 33)),
    y: b64uEncode(pub.slice(33, 65)),
    d: env.VAPID_PRIVATE_KEY,
    ext: true,
  }, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, textEnc.encode(unsigned));

  return `vapid t=${unsigned}.${b64uEncode(sig)}, k=${env.VAPID_PUBLIC_KEY}`;
}

async function encryptPushPayload(sub, plaintext) {
  const uaPublic = b64uDecode(sub.keys.p256dh);
  const authSecret = b64uDecode(sub.keys.auth);

  const asKeys = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", asKeys.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdhSecret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, asKeys.privateKey, 256));

  const prkKey = await hmacSha256(authSecret, ecdhSecret);
  const ikm = await hmacSha256(prkKey, concatBytes(textEnc.encode("WebPush: info\0"), uaPublic, asPublic, new Uint8Array([1])));

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmacSha256(salt, ikm);
  const cek = (await hmacSha256(prk, concatBytes(textEnc.encode("Content-Encoding: aes128gcm\0"), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmacSha256(prk, concatBytes(textEnc.encode("Content-Encoding: nonce\0"), new Uint8Array([1])))).slice(0, 12);

  const aesKey = await crypto.subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["encrypt"]);
  const record = concatBytes(textEnc.encode(plaintext), new Uint8Array([2]));
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aesKey, record));

  const recordSize = new Uint8Array([0, 0, 16, 0]); // 4096
  return concatBytes(salt, recordSize, new Uint8Array([asPublic.length]), asPublic, ciphertext);
}

async function sendWebPush(env, sub, payloadText) {
  const body = await encryptPushPayload(sub, payloadText);
  return fetch(sub.endpoint, {
    method: "POST",
    headers: {
      "Authorization": await vapidAuthorization(env, sub.endpoint),
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      "TTL": "86400",
      "Urgency": "high",
    },
    body,
  });
}
