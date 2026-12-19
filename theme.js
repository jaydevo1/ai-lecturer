/* =========================================================
   THEME + SHELL  (theme.js)
   Loaded in the <head> of every page except the classroom.
   1. Light by default; the learner can switch to dark (remembered on this device).
   2. Adds the top strip (name, theme switch, account) and the bottom menu
      to pages whose <body> has data-nav="home|courses|quizzes".
   The classroom is always dark and does not use this file.
   ========================================================= */
(function () {
  var KEY = "lecturerTheme";
  function savedTheme() { try { return localStorage.getItem(KEY) === "dark" ? "dark" : "light"; } catch (e) { return "light"; } }
  document.documentElement.setAttribute("data-theme", savedTheme());

  var ICONS = {
    home:    '<path d="M3 11.5 12 4l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
    courses: '<path d="M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2z"/><path d="M4 19V5"/><path d="M9 7h6"/>',
    class:   '<path d="m2 9 10-5 10 5-10 5z"/><path d="M6 11.5V16c0 1.5 3 3 6 3s6-1.5 6-3v-4.5"/>',
    tma:     '<path d="M4 5h16v11H9l-5 4z"/><path d="M9 10l2 2 4-4"/>',
    exam:    '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8M8 12h8M8 16h4"/>',
    quiz:    '<rect x="5" y="3" width="14" height="18" rx="2"/><path d="m9 9 1.5 1.5L13 8"/><path d="M9 15h6"/>',
    sun:     '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
    install: '<path d="M12 3v12"/><path d="m7 11 5 5 5-5"/><path d="M5 20h14"/>',
    gear:    '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
    moon:    '<path d="M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5z"/>'
  };
  function svg(name) {
    return '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + ICONS[name] + "</svg>";
  }

  /* ---- installable app (PWA): manifest + service worker (sw.js also receives screenshots shared from the phone) ---- */
  try {
    var mf = document.createElement("link"); mf.rel = "manifest"; mf.href = "manifest.json"; document.head.appendChild(mf);
    var tc = document.createElement("meta"); tc.name = "theme-color"; tc.content = "#4f63e6"; document.head.appendChild(tc);
    if ("serviceWorker" in navigator && location.protocol !== "file:") window.addEventListener("load", function () { navigator.serviceWorker.register("sw.js").catch(function () { /* fine */ }); });
  } catch (e) { /* fine */ }

  /* ---- INSTALL BUTTON ----
     Chrome fires "beforeinstallprompt" once, early. We keep that event so an Install button can use it any time.
     When there is no event (iPhone, or Chrome already showed it), the button opens a short how-to sheet.
     Hidden when the app is already installed / opened as an app. */
  var installEvent = null;
  function isInstalled() {
    try { return window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true; } catch (e) { return false; }
  }
  window.addEventListener("beforeinstallprompt", function (ev) { ev.preventDefault(); installEvent = ev; refreshInstallUi(); });
  window.addEventListener("appinstalled", function () { installEvent = null; try { localStorage.setItem("novedaInstalled", "1"); } catch (e) { /* fine */ } refreshInstallUi(); });
  function wasInstalled() { try { return localStorage.getItem("novedaInstalled") === "1"; } catch (e) { return false; } }
  function refreshInstallUi() {
    var gone = isInstalled();
    var els = document.querySelectorAll("[data-install]");
    for (var i = 0; i < els.length; i++) els[i].hidden = gone;
  }
  function showInstallSheet() {
    if (document.getElementById("installSheet")) return;
    var ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
    var steps = ios
      ? "Tap the <b>Share</b> button in Safari, then <b>Add to Home Screen</b>."
      : "Tap the <b>3-dot menu</b> in Chrome, then <b>Install app</b> (or <b>Add to Home screen</b>).";
    var wrap = document.createElement("div");
    wrap.id = "installSheet"; wrap.className = "install-sheet";
    wrap.innerHTML = '<div class="install-card" role="dialog" aria-modal="true"><h2>Install Adroove</h2><p>' + steps + '</p><p class="install-small">Then Adroove opens like a normal app from your home screen.</p><button type="button" class="install-ok">Got it</button></div>';
    wrap.addEventListener("click", function (e) { if (e.target === wrap || e.target.className === "install-ok") wrap.remove(); });
    document.body.appendChild(wrap);
  }
  function doInstall() {
    if (installEvent) {
      var ev = installEvent; installEvent = null;
      try { ev.prompt(); } catch (e) { showInstallSheet(); }
      refreshInstallUi();
    } else showInstallSheet();
  }
  /* any element with data-install-btn starts the install; pages can add their own (the TMA page does) */
  document.addEventListener("click", function (e) {
    var b = e.target.closest && e.target.closest("[data-install-btn]");
    if (b) { e.preventDefault(); doInstall(); }
  });
  document.addEventListener("DOMContentLoaded", refreshInstallUi);
  function lastDoc() { try { return localStorage.getItem("lastDocId") || ""; } catch (e) { return ""; } }
  function hasLesson() { try { return !!sessionStorage.getItem("currentLesson"); } catch (e) { return false; } }
  function session() { try { return typeof getSession === "function" ? getSession() : null; } catch (e) { return null; } }

  function build() {
    var page = document.body.getAttribute("data-nav");
    if (!page) return;

    /* ---- top strip ---- */
    var top = document.createElement("header");
    top.className = "shell-top";
    var brand = document.createElement("a");
    brand.className = "shell-brand"; brand.href = "generate.html";
    brand.innerHTML = '<img class="shell-logo" src="images/noveda-icon.svg" alt="" width="26" height="26"><span>Adroove</span>';

    var tools = document.createElement("div");
    tools.className = "shell-tools";

    var toggle = document.createElement("button");
    toggle.type = "button"; toggle.className = "shell-icon";
    function paintToggle() {
      var dark = document.documentElement.getAttribute("data-theme") === "dark";
      toggle.innerHTML = svg(dark ? "sun" : "moon");
      toggle.setAttribute("aria-label", dark ? "Switch to light mode" : "Switch to dark mode");
    }
    toggle.addEventListener("click", function () {
      var next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
      document.documentElement.setAttribute("data-theme", next);
      try { localStorage.setItem(KEY, next); } catch (e) { /* fine */ }
      paintToggle();
    });
    paintToggle();

    var s = session();
    var user = s && s.user ? s.user : null;
    var avatar = document.createElement(user ? "button" : "a");
    avatar.className = "shell-avatar";
    if (user) {
      avatar.type = "button";
      avatar.textContent = String(user.name || user.email || "?").trim().charAt(0).toUpperCase();
      avatar.setAttribute("aria-label", "Your account");
      var menu = document.createElement("div");
      menu.className = "shell-menu"; menu.hidden = true;
      var who = document.createElement("p");
      who.textContent = user.name || user.email;
      var out = document.createElement("button");
      out.type = "button"; out.textContent = "Log out";
      out.addEventListener("click", async function () {
        try { await authLogOut(); } catch (e) { /* fine */ }
        window.location.href = "generate.html";
      });
      var settingsLink = document.createElement("a");
      settingsLink.href = "settings.html"; settingsLink.textContent = "Settings"; settingsLink.className = "shell-menu-link";
      menu.append(who, settingsLink, out);
      avatar.addEventListener("click", function (ev) { ev.stopPropagation(); menu.hidden = !menu.hidden; });
      document.addEventListener("click", function () { menu.hidden = true; });
      var gear = document.createElement("a");
      gear.href = "settings.html"; gear.className = "shell-icon"; gear.setAttribute("aria-label", "Settings"); gear.title = "Settings"; gear.innerHTML = svg("gear");
      tools.append(toggle, gear, avatar, menu);
    } else {
      avatar.href = "login.html"; avatar.textContent = "Log in"; avatar.className = "shell-login";
      var gear2 = document.createElement("a");
      gear2.href = "settings.html"; gear2.className = "shell-icon"; gear2.setAttribute("aria-label", "Settings"); gear2.title = "Settings"; gear2.innerHTML = svg("gear");
      tools.append(toggle, gear2, avatar);
    }
    var fbUrl = window.APP_CONFIG && window.APP_CONFIG.feedbackUrl;
    if (fbUrl) {
      var fb = document.createElement("a");
      fb.className = "shell-feedback"; fb.href = fbUrl; fb.target = "_blank"; fb.rel = "noopener";
      fb.textContent = "Feedback";
      tools.prepend(fb);
    }
    if (page === "home" && !isInstalled()) {
      var inst = document.createElement("button");
      inst.type = "button"; inst.className = "shell-install"; inst.setAttribute("data-install", ""); inst.setAttribute("data-install-btn", "");
      inst.setAttribute("aria-label", "Install Adroove as an app");
      inst.innerHTML = svg("install") + "<span>Install app</span>";
      tools.prepend(inst);
    }
    top.append(brand, tools);
    document.body.prepend(top);

    /* ---- greeting on the home page ---- */
    var greet = document.getElementById("pageGreeting");
    if (greet) {
      var h = new Date().getHours();
      var part = h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : "Good evening";
      var first = user && user.name ? String(user.name).trim().split(/\s+/)[0] : "";
      greet.textContent = first ? part + ", " + first : "Welcome";
    }
    var cont = document.getElementById("continueCard");
    if (cont && lastDoc()) { var lt = ""; try { lt = localStorage.getItem("lastTopic:" + lastDoc()) || ""; } catch (e) { /* fine */ }
      cont.href = "outline.html?doc=" + encodeURIComponent(lastDoc()) + (lt ? "&at=" + encodeURIComponent(lt) : ""); cont.hidden = false; }

    /* ---- bottom menu ---- */
    var doc = lastDoc();
    var items = [
      { key: "home",    label: "Home",      icon: "home",    href: "generate.html" },
      { key: "courses", label: "Courses",   icon: "courses", href: doc ? "outline.html?doc=" + encodeURIComponent(doc) : "generate.html#savedCard" },
      { key: "class",   label: "Classroom", icon: "class",   href: hasLesson() ? "classroom.html" : (doc ? "outline.html?doc=" + encodeURIComponent(doc) : "generate.html") },
      { key: "exam",    label: "Exam",      icon: "exam",    href: "exam.html" },
      { key: "tma",     label: "TMA",       icon: "tma",     href: "solve.html" }
    ];
    var nav = document.createElement("nav");
    nav.className = "shell-nav"; nav.setAttribute("aria-label", "Main menu");
    items.forEach(function (it) {
      var a = document.createElement("a");
      a.href = it.href;
      if (it.key === page) a.className = "is-on";
      a.innerHTML = svg(it.icon) + "<span>" + it.label + "</span>";
      nav.append(a);
    });
    document.body.append(nav);
    document.body.classList.add("has-nav");
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", build); else build();
})();
