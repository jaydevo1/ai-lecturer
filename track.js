/* =========================================================
   USAGE COUNTER (track.js) - anonymous
   Sends tiny messages like "open generate.html" or "upload" to our server so the owner can see
   how many people used the app. It stores NO name, email, phone number, or PDF content.
   A random visitor id (not linked to a person) is kept in this browser so one person counts once.
   ========================================================= */
(function () {
  var cfg = window.APP_CONFIG || {};
  var local = ["127.0.0.1", "localhost", ""].indexOf(location.hostname) >= 0;
  var base = local ? "http://127.0.0.1:3000" : String(cfg.serverUrl || "").replace(/\/+$/, "");

  function visitorId() {
    var id = "";
    try { id = localStorage.getItem("visitorId") || ""; } catch (e) { id = ""; }
    if (!/^[a-f0-9]{16}$/.test(id)) {
      id = "";
      for (var i = 0; i < 16; i++) id += Math.floor(Math.random() * 16).toString(16);
      try { localStorage.setItem("visitorId", id); } catch (e) { /* private mode: counts as a new visitor each time */ }
    }
    return id;
  }

  // trackEvent("upload") from any page. It never stops the app if it fails.
  window.trackEvent = function (event) {
    if (!base || base.indexOf("PASTE-YOUR") >= 0) return;
    var page = (location.pathname.split("/").pop() || "home").replace(/[^a-z.]/gi, "").slice(0, 30);
    try {
      fetch(base + "/api/track", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ vid: visitorId(), event: event, page: page, device: window.innerWidth < 800 ? "phone" : "desktop" }),
        keepalive: true
      }).catch(function () { /* ignore */ });
    } catch (e) { /* ignore */ }
  };

  window.trackEvent("open");
})();
