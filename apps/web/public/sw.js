// The relay PWA's service worker: the app shell opens offline (the read-only cache lives in IndexedDB).
// Hashed `assets/` are immutable (cache first); navigations go to the network first, the cache when away.
// Only same-origin GETs under this scope are touched; the E2EE WebSocket never passes through here.
const PREFIX = "elabox-shell-";
const GEN = self.__ELAB_GEN ?? "";
const CACHE = `${PREFIX}${GEN || "v1"}`;

self.addEventListener("install", (e) => {
  e.waitUntil(
    (async () => {
      const scope = self.registration.scope;
      const q = GEN ? `?gen=${encodeURIComponent(GEN)}` : "";
      await caches.delete(CACHE);
      try {
        const res = await fetch(new URL(`asset-manifest.json${q}`, scope), { cache: "no-cache" });
        if (!res.ok) throw new Error(`manifest HTTP ${res.status}`);
        const assets = await res.json();
        if (!Array.isArray(assets) || assets.length === 0) throw new Error("empty asset manifest");
        const items = [
          { key: new URL("", scope).href, fetchUrl: new URL(q || "", scope).href },
          { key: new URL("manifest.webmanifest", scope).href, fetchUrl: new URL("manifest.webmanifest", scope).href },
          ...assets
            .filter((p) => p !== "sw.js")
            .map((p) => ({
              key: new URL(p, scope).href,
              fetchUrl: new URL(`${p}${q}`, scope).href,
            })),
        ];
        const seen = new Set();
        const unique = items.filter((it) => (seen.has(it.key) ? false : (seen.add(it.key), true)));
        // Buffer every full body from this exact generation before touching CacheStorage so a mid-stream failure or concurrent deploy never mixes generations.
        const staged = await Promise.all(
          unique.map(async ({ key, fetchUrl }) => {
            const r = await fetch(fetchUrl, key.includes("/assets/") ? undefined : { cache: "no-cache" });
            if (!r.ok) throw new Error(`asset HTTP ${r.status}: ${fetchUrl}`);
            const buf = await r.arrayBuffer();
            return [key, new Response(buf, { status: r.status, statusText: r.statusText, headers: r.headers })];
          }),
        );
        const cache = await caches.open(CACHE);
        await Promise.all(staged.map(([key, r]) => cache.put(key, r)));
      } catch (err) {
        await caches.delete(CACHE);
        throw err;
      }
      await self.skipWaiting();
    })(),
  );
});
self.addEventListener("activate", (e) =>
  e.waitUntil(
    (async () => {
      for (const k of await caches.keys()) if (k.startsWith(PREFIX) && k !== CACHE) await caches.delete(k);
      await self.clients.claim();
    })(),
  ),
);

self.addEventListener("fetch", (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (
    req.method !== "GET" ||
    url.origin !== location.origin ||
    !url.pathname.startsWith(new URL(self.registration.scope).pathname)
  )
    return;
  // The installed generation's shell cache is immutable: online navigations return network responses directly without overwriting cached HTML.
  const hit = (target, opts) => caches.open(CACHE).then((c) => c.match(target, opts));
  if (url.pathname.includes("/assets/")) {
    e.respondWith(hit(req).then((m) => m ?? fetch(req)));
  } else if (req.mode === "navigate") {
    e.respondWith(
      fetch(req).catch(() => hit(req, { ignoreSearch: true }).then((m) => m ?? hit(self.registration.scope))),
    );
  } else {
    e.respondWith(fetch(req).catch(() => hit(req)));
  }
});
