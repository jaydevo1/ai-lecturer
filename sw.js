/* =========================================================
   SERVICE WORKER (sw.js)
   Two jobs only:
   1. Makes the site installable (Add to home screen).
   2. Catches a screenshot shared to Edovion from the phone's Share menu: GitHub Pages cannot receive a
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
      let count = 0, full = false;
      try {
        const form = await event.request.formData();
        const files = form.getAll("shot").filter(function (f) { return f && f.size; });
        const cache = await caches.open(SHARE_CACHE);
        let have = (await cache.keys()).length;
        for (const f of files) {
          if (have >= 10) { full = true; break; }
          // keys sort in the order they were shared
          await cache.put(new Request("https://list.local/" + String(Date.now()).padStart(15, "0") + "-" + have), new Response(f, { headers: { "Content-Type": f.type || "image/png" } }));
          have++;
        }
        count = have;
      } catch (error) { /* show the page anyway */ }
      return new Response(addedPage(count, full), { headers: { "Content-Type": "text/html; charset=utf-8" } });
    })());
  }
});

// The small page shown right after a share. It tries to close itself, so you land back on your TMA.
function addedPage(count, full) {
  const msg = full ? "Your list is full (10). Open Edovion to get the answers." : "Added \u2713 " + count + " in your list";
  return '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Edovion</title>' +
    '<style>body{margin:0;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;font-family:system-ui,sans-serif;background:#f6f7fb;color:#1b2140;text-align:center;padding:24px}' +
    'h1{margin:0;font-size:1.4rem}p{margin:0;color:#5b6385}a{font-weight:700;padding:12px 20px;border-radius:14px;text-decoration:none;background:linear-gradient(90deg,#4f63e6,#7a5ce6);color:#fff}a.s{background:#fff;color:#1b2140;border:1px solid #d7dbf0}</style></head><body>' +
    '<h1>' + msg + '</h1><p>Press Back to return to your TMA and share the next one.</p>' +
    '<a href="./solve.html?go=1">Get the answers now</a><a class="s" href="./solve.html">See my list</a>' +
    '<script>setTimeout(function(){try{window.close()}catch(e){}},1400)</script></body></html>';
}
