"use strict";

const CACHE_PREFIX = "manbanpai-pwa-";
const CACHE_NAME = CACHE_PREFIX + "shell-v2";
const APP_SHELL = ["/offline.html", "/manifest.webmanifest", "/pwa-icon.svg", "/pwa-icon-192.png", "/pwa-icon-512.png"];
const NEVER_CACHE = [
  "/api/", "/media/", "/scores/", "/score-assets/",
  "/shared-covers/", "/__mb_generation/"
];

self.addEventListener("install", event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await cache.addAll(APP_SHELL);
  })());
  // Keep the new worker waiting until the user chooses to update.
});

self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys
      .filter(key => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
      .map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener("message", event => {
  if (event.data && event.data.type === "SKIP_WAITING") self.skipWaiting();
});

function privatePath(pathname) {
  return NEVER_CACHE.some(prefix => pathname.startsWith(prefix));
}
function cacheable(response) {
  if (!response || !response.ok || response.type !== "basic") return false;
  const control = response.headers.get("Cache-Control") || "";
  return !/\b(no-store|private)\b/i.test(control) &&
    !response.headers.has("Set-Cookie");
}

self.addEventListener("fetch", event => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || privatePath(url.pathname)) return;

  if (request.mode === "navigate") {
    event.respondWith((async () => {
      try {
        const response = await fetch(request);
        const type = response.headers.get("Content-Type") || "";
        if (url.pathname === "/" && type.includes("text/html") && cacheable(response)) {
          const cache = await caches.open(CACHE_NAME);
          await cache.put("/", response.clone());
        }
        return response;
      } catch (_) {
        const cache = await caches.open(CACHE_NAME);
        if (url.pathname === "/") {
          const home = await cache.match("/");
          if (home) return home;
        }
        return await cache.match("/offline.html") ||
          new Response("目前離線，請重新連線後再試。", {
            status: 503,
            headers: { "Content-Type": "text/plain; charset=utf-8" }
          });
      }
    })());
    return;
  }

  const isStatic =
    ["script", "style", "image", "font", "worker"].includes(request.destination) ||
    url.pathname.startsWith("/assets/") ||
    url.pathname === "/manifest.webmanifest" ||
    url.pathname === "/pwa-icon.svg";
  if (!isStatic) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(request);
    if (cached) return cached;
    try {
      const response = await fetch(request);
      if (cacheable(response)) await cache.put(request, response.clone());
      return response;
    } catch (_) {
      return new Response("", { status: 503, statusText: "Offline" });
    }
  })());
});