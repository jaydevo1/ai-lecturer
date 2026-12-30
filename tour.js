/* =========================================================
   QUICK TOUR  (tour.js)
   Shows once, on the Home page, the first time someone opens Edovion on a device.
   A dimmed screen with a glowing ring around one thing at a time and a short sentence about it.
   "Skip" or finishing saves a flag in this browser so it does not show again.
   The "Show the quick tour" link at the bottom of Home runs it again.
   ========================================================= */
(function () {
  const FLAG = "noveda_tour_done";
  function navLink(label) {   // find a menu item by its words
    return Array.from(document.querySelectorAll(".shell-nav a")).find(function (a) { return a.textContent.trim() === label; }) || null;
  }
  const STEPS = [
    { find: function () { const f = document.getElementById("uploadForm"); return f ? f.closest("section") : null; },
      title: "Start here", text: "Upload your course PDF or photos. Edovion reads it and builds your contents." },
    { find: function () { return navLink("Courses"); },
      title: "Your courses", text: "Open a course, pick a topic and your lecturer teaches it. Quiz and Summary cards are there too." },
    { find: function () { return navLink("Exam"); },
      title: "Exam practice", text: "Practise questions in the real exam style, with a timer and a score." },
    { find: function () { return navLink("TMA"); },
      title: "TMA helper", text: "Stuck on a TMA? Share or capture the questions and get answers from your own course." }
  ];

  const css = ".tour-ring{position:fixed;z-index:9998;border-radius:16px;pointer-events:none;box-shadow:0 0 0 9999px rgba(8,12,30,.62);transition:all .25s ease}" +
    ".tour-ring::after{content:'';position:absolute;inset:-3px;border-radius:19px;border:3px solid #8a9bff;box-shadow:0 0 18px 4px rgba(122,108,240,.75);animation:tourPulse 1.5s ease-in-out infinite}" +
    "@keyframes tourPulse{0%,100%{opacity:.55;transform:scale(1)}50%{opacity:1;transform:scale(1.025)}}" +
    "@media (prefers-reduced-motion:reduce){.tour-ring::after{animation:none}}" +
    ".tour-block{position:fixed;inset:0;z-index:9997}" +
    ".tour-bubble{position:fixed;z-index:9999;width:min(300px,calc(100vw - 32px));background:var(--card,#fff);color:var(--ink,#1c2340);border:1px solid var(--line,#dde2ef);border-radius:16px;padding:14px 16px;box-shadow:0 12px 40px rgba(0,0,0,.35);font-family:inherit}" +
    ".tour-bubble h3{margin:0 0 4px;font-size:1.02rem}.tour-bubble p{margin:0 0 12px;line-height:1.45;font-size:.93rem}" +
    ".tour-row{display:flex;align-items:center;justify-content:space-between;gap:10px}.tour-dots{color:var(--muted,#5d6785);font-size:.8rem}" +
    ".tour-btns{display:flex;gap:8px}.tour-btn{font:inherit;font-weight:700;padding:9px 16px;border-radius:12px;border:1px solid var(--line,#dde2ef);background:transparent;color:var(--ink,#1c2340);cursor:pointer}" +
    ".tour-btn.go{background:linear-gradient(90deg,var(--accent,#4a63e7),var(--accent2,#7a6cf0));color:#fff;border:0}" +
    ".tour-link{display:block;margin:18px auto 0;background:none;border:0;color:var(--accent,#4a63e7);font:inherit;font-weight:600;cursor:pointer}";

  let ring, block, bubble, index = 0, steps = [], rafId = 0;

  function done() { try { localStorage.setItem(FLAG, "1"); } catch (e) { /* fine */ } }
  function stop() { cancelAnimationFrame(rafId); [ring, block, bubble].forEach(function (n) { if (n) n.remove(); }); window.removeEventListener("resize", place); ring = block = bubble = null; done(); }

  function place() {
    if (!ring) return;
    const s = steps[index], t = s.el, r = t.getBoundingClientRect(), pad = 6;
    ring.style.left = r.left - pad + "px"; ring.style.top = r.top - pad + "px";
    ring.style.width = r.width + pad * 2 + "px"; ring.style.height = r.height + pad * 2 + "px";
    const bw = bubble.offsetWidth, bh = bubble.offsetHeight, vw = innerWidth, vh = innerHeight;
    let left, top;
    if (vw >= 900 && r.right + bw + 24 < vw && r.left < 300) { left = r.right + 18; top = Math.max(12, Math.min(r.top, vh - bh - 12)); }   // side menu: bubble to the right
    else {
      left = Math.max(16, Math.min(r.left + r.width / 2 - bw / 2, vw - bw - 16));
      top = r.bottom + 18 + bh < vh ? r.bottom + 18 : Math.max(12, r.top - bh - 18);
    }
    bubble.style.left = left + "px"; bubble.style.top = top + "px";
  }

  function show() {
    const s = steps[index];
    s.el.scrollIntoView({ block: "center", behavior: "auto" });
    bubble.textContent = "";
    const h = document.createElement("h3"); h.textContent = s.title;
    const p = document.createElement("p"); p.textContent = s.text;
    const row = document.createElement("div"); row.className = "tour-row";
    const dots = document.createElement("span"); dots.className = "tour-dots"; dots.textContent = (index + 1) + " of " + steps.length;
    const btns = document.createElement("div"); btns.className = "tour-btns";
    const skip = document.createElement("button"); skip.className = "tour-btn"; skip.type = "button"; skip.textContent = "Skip";
    skip.addEventListener("click", stop);
    const next = document.createElement("button"); next.className = "tour-btn go"; next.type = "button";
    next.textContent = index === steps.length - 1 ? "Got it" : "Next";
    next.addEventListener("click", function () { if (index === steps.length - 1) stop(); else { index++; show(); } });
    if (index < steps.length - 1) btns.append(skip);
    btns.append(next); row.append(dots, btns);
    bubble.append(h, p, row);
    setTimeout(place, 60);
    // The page can still be filling in (welcome gift card, your courses list) and push things down. So we look again
    // a moment later and scroll to the thing once more, and the ring follows it on every frame.
    [500, 1400, 2600].forEach(function (ms) {
      setTimeout(function () { if (ring && steps[index] === s) { s.el.scrollIntoView({ block: "center", behavior: "auto" }); place(); } }, ms);
    });
  }

  function follow() { if (!ring) return; place(); rafId = requestAnimationFrame(follow); }

  function start() {
    steps = STEPS.map(function (s) { return { title: s.title, text: s.text, el: s.find() }; }).filter(function (s) { return s.el && s.el.offsetParent !== null; });
    if (!steps.length || ring) return;
    const style = document.createElement("style"); style.textContent = css; document.head.append(style);
    block = document.createElement("div"); block.className = "tour-block";
    ring = document.createElement("div"); ring.className = "tour-ring";
    bubble = document.createElement("div"); bubble.className = "tour-bubble"; bubble.setAttribute("role", "dialog");
    document.body.append(block, ring, bubble);
    window.addEventListener("resize", place);
    index = 0; show();
    rafId = requestAnimationFrame(follow);
  }

  window.addEventListener("load", function () {
    // the replay link
    const main = document.querySelector("main") || document.body;
    const link = document.createElement("button"); link.type = "button"; link.className = "tour-link"; link.textContent = "Show the quick tour";
    link.addEventListener("click", start);
    const st = document.createElement("style"); st.textContent = css; document.head.append(st);
    main.append(link);
    let seen = false; try { seen = localStorage.getItem(FLAG) === "1"; } catch (e) { /* fine */ }
    const loggedIn = typeof getSession === "function" && getSession();   // guests get the sign-up pop-up first; the tour waits until they are in
    if ((!seen && loggedIn) || /[?&]tour=1/.test(location.search)) setTimeout(start, 2200);
  });
})();
