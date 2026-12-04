const CACHE_NAME = "nyong-log-v2";

const APP_SHELL = [
  "./",
  "./index.html",
  "./manifest.json",
  "./icons/icon-192.png",
  "./icons/icon-512.png"
];

self.addEventListener("install", event => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache => cache.addAll(APP_SHELL))
  );
  self.skipWaiting();
});

self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(
        keys
          .filter(key => key !== CACHE_NAME)
          .map(key => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener("message", event => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

// 일정 알림: Worker가 보낸 푸시를 알림으로 띄운다.
self.addEventListener("push", event => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { body: event.data ? event.data.text() : "" };
  }

  // 열려 있는 앱 화면에 도착/표시 결과를 알려 줘서, 테스트할 때 어디서 막혔는지 볼 수 있게 한다.
  const report = msg => self.clients.matchAll({ type: "window", includeUncontrolled: true })
    .then(list => list.forEach(c => c.postMessage({ type: "nyonglog-push", ...msg })))
    .catch(() => {});

  event.waitUntil(
    self.registration.showNotification(data.title || "Nyong Log", {
      body: data.body || "",
      tag: data.tag || undefined,
      renotify: Boolean(data.tag),
      icon: "./icons/icon-192.png",
      badge: "./icons/icon-192.png",
      data: { url: data.url || "./" }
    })
      .then(() => report({ shown: true, tag: data.tag || "" }))
      .catch(err => report({ shown: false, tag: data.tag || "", error: String(err && err.message || err) }))
  );
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || "./", self.registration.scope).href;

  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(list => {
      if (!target.startsWith(self.registration.scope)) return self.clients.openWindow(target);
      const existing = list.find(c => c.url.startsWith(self.registration.scope));
      if (existing) {
        // 이미 열린 앱이면 알림이 가리키는 화면(예: 그 날짜의 캘린더)으로 옮긴다.
        existing.postMessage({ type: "nyonglog-open", url: target });
        return existing.focus();
      }
      return self.clients.openWindow(target);
    })
  );
});

// 화면 파일은 네트워크를 먼저 쓰고, 오프라인일 때만 캐시를 쓴다 (수정본이 바로 반영되도록).
self.addEventListener("fetch", event => {
  const url = new URL(event.request.url);

  if (url.pathname.includes("/api/")) {
    return;
  }

  if (event.request.method !== "GET" || url.origin !== self.location.origin) {
    return;
  }

  event.respondWith(
    fetch(event.request, { cache: "no-store" })
      .then(res => {
        if (res.ok) {
          const resClone = res.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(event.request, resClone));
        }
        return res;
      })
      .catch(() => caches.match(event.request).then(cached => cached || caches.match("./index.html")))
  );
});
