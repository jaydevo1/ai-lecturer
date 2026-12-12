/* =========================================================
   SERVICE WORKER (sw.js)
   Two jobs only:
   1. Makes the site installable (Add to home screen).
   2. Catches a screenshot shared to Noveda from the phone's Share menu: GitHub Pages cannot receive a
      POST, so this worker takes it, keeps the picture in a small cache, and opens solve.html.
   It does NOT cache pages, so your updates always show at once.
   ========================================================= */
const SHARE_CACHE = "noveda-shared-shot";

self.addEventListener("install", function () { self.skipWaiting(); });
self.addEventListener("activate", function (event) { event.waitUntil(self.clients.claim()); });

self.addEventListener("fetch", function (event) {
  const url = new URL(event.request.url);
  if (event.request.method === "POST" && url.pathname.endsWith("/solve-share")) {
    event.respondWith((async function () {
      try {
        const form = await event.request.formData();
        const files = form.getAll("shot").filter(function (f) { return f && f.size; }).slice(0, 10);
        if (files.length) {
          await caches.delete(SHARE_CACHE);
          const cache = await caches.open(SHARE_CACHE);
          for (let i = 0; i < files.length; i++) await cache.put("shot-" + i, new Response(files[i], { headers: { "Content-Type": files[i].type || "image/png" } }));
        }
      } catch (error) { /* open the solver anyway */ }
      return Response.redirect(new URL("./solve.html?shared=1", self.registration.scope).href, 303);
    })());
  }
});
