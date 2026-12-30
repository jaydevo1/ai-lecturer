/* =========================================================
   COMMON HELPERS shared by generate.html and outline.html

   - SERVER_URL: where our Node server lives
   - saved preferences (level, difficulty, approach) so you
     choose them once and every page remembers
   - postJson(): sends data to the server and gives back the answer
   - startWaitTimer(): shows a running "12s" counter while waiting
   ========================================================= */

// ---- WHERE IS THE SERVER? ----
// On your own computer the server is at 127.0.0.1:3000.
// Once the pages are online (GitHub Pages), they must talk to the ONLINE server.
// The online address now lives in config.js (paste your Render address there, once).
const APP_CONFIG = window.APP_CONFIG || {};
const ONLINE_SERVER_URL = String(APP_CONFIG.serverUrl || "").replace(/\/+$/, "");

const IS_LOCAL = ["127.0.0.1", "localhost", ""].includes(window.location.hostname);
const SERVER_URL = IS_LOCAL ? "http://127.0.0.1:3000" : ONLINE_SERVER_URL;
const ACCESS_CODE_KEY = "accessCode";
const PREFS_KEY = "lecturerPrefs";

// Used when nothing is saved yet. Revision mode is the default: quick key points for exam study.
// (Study mode (value "exam") = full detail in the material's exact wording; Explain = teaches freely.)
const DEFAULT_PREFS = { level: "University", difficulty: "Standard", approach: "exam" };

// The three approaches, shown as buttons instead of a drop-down so nobody forgets they exist
const APPROACHES = [
  { value: "revision", name: "Quick Review", note: "Short and straight to the point: the main definitions, important concepts and key points. Best for quick revision and exam preparation." },
  { value: "exam", name: "Full Lesson", note: "A complete classroom-style lesson covering the definitions, types, features and important concepts, with examples and detailed explanations. Best for understanding a topic thoroughly." },
  { value: "explain", name: "Explain Simply", note: "Simple, everyday language, relatable examples and analogies. Complex ideas are broken down without unnecessary technical language." }
];

function loadPrefs() {
  try {
    const saved = JSON.parse(localStorage.getItem(PREFS_KEY) || "{}");
    // Choices saved before Revision mode existed: start again from the new default approach
    if (saved.approachV !== 3) delete saved.approach;
    return Object.assign({}, DEFAULT_PREFS, saved);
  } catch (error) {
    return Object.assign({}, DEFAULT_PREFS);   // storage blocked or broken: use defaults
  }
}

function savePrefs(prefs) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(Object.assign({}, prefs, { approachV: 3 })));
  } catch (error) {
    // not saving is fine, the page still works
  }
}

// Connects the three <select> boxes to the saved preferences.
// Returns a function that reads the current choices.
function bindPrefs(levelEl, difficultyEl, approachEl) {
  // the hidden <select> always holds the three approaches, whatever the page's HTML lists
  approachEl.innerHTML = "";
  APPROACHES.forEach(function (a) {
    const option = document.createElement("option");
    option.value = a.value;
    option.textContent = a.name;
    approachEl.append(option);
  });

  const prefs = loadPrefs();
  levelEl.value = prefs.level;
  difficultyEl.value = prefs.difficulty;
  approachEl.value = prefs.approach;

  function read() {
    return { level: levelEl.value, difficulty: difficultyEl.value, approach: approachEl.value };
  }
  [levelEl, difficultyEl, approachEl].forEach(function (el) {
    el.addEventListener("change", function () { savePrefs(read()); });
  });
  buildApproachPicker(approachEl);
  return read;
}

// Three visible buttons (one highlighted) that control the hidden approach <select>
function buildApproachPicker(selectEl) {
  selectEl.hidden = true;
  const picker = document.createElement("div");
  picker.className = "approach-picker";
  picker.setAttribute("role", "radiogroup");
  picker.setAttribute("aria-label", "Approach");
  const note = document.createElement("p");
  note.className = "approach-note";

  function refresh() {
    picker.querySelectorAll(".approach-btn").forEach(function (btn) {
      const on = btn.dataset.value === selectEl.value;
      btn.classList.toggle("is-on", on);
      btn.setAttribute("aria-checked", on ? "true" : "false");
    });
    const current = APPROACHES.find(function (a) { return a.value === selectEl.value; });
    note.textContent = current ? current.note : "";
  }

  APPROACHES.forEach(function (a) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "approach-btn";
    btn.dataset.value = a.value;
    btn.setAttribute("role", "radio");
    btn.textContent = a.name;
    btn.addEventListener("click", function () {
      selectEl.value = a.value;
      selectEl.dispatchEvent(new Event("change", { bubbles: true }));   // saves the choice
      refresh();
    });
    picker.append(btn);
  });

  selectEl.insertAdjacentElement("afterend", picker);
  picker.insertAdjacentElement("afterend", note);
  refresh();
}

/* =========================================================
   ACCOUNTS (log in / sign up / log out)
   The login service is Supabase. We talk to it with plain fetch(). The "session" (login pass + name)
   is kept in this browser. Guests have no session and everything still works for them.
   ========================================================= */
const SESSION_KEY = "lecturerSession";

// A random id for THIS phone or computer (kept in the browser). The server uses it, with the network address,
// to give each new device its welcome trial only once, whichever email is used on it.
function getDeviceId() {
  try {
    let id = localStorage.getItem("noveda_device") || "";
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(id)) {
      const bytes = new Uint8Array(18);
      (window.crypto || window.msCrypto).getRandomValues(bytes);
      id = Array.from(bytes, function (b) { return b.toString(16).padStart(2, "0"); }).join("");
      localStorage.setItem("noveda_device", id);
    }
    return id;
  } catch (error) { return ""; }
}

function accountsReady() { return Boolean(APP_CONFIG.supabaseUrl && APP_CONFIG.supabaseKey); }
function getSession() {
  try { return JSON.parse(localStorage.getItem(SESSION_KEY) || "null"); } catch (error) { return null; }
}
function saveSession(session) { try { localStorage.setItem(SESSION_KEY, JSON.stringify(session)); } catch (error) { /* ignore */ } }
function clearSession() { try { localStorage.removeItem(SESSION_KEY); } catch (error) { /* ignore */ } }

// The learner's first name (empty for guests): the lecturer uses it when he welcomes you
function getLearnerName() {
  const session = getSession();
  const name = session && session.user && session.user.name ? String(session.user.name).trim() : "";
  return name.split(/\s+/)[0] || "";
}

function friendlyAuthError(data) {
  const raw = String(data.error_description || data.msg || data.message || data.error || "");
  const m = raw.toLowerCase();
  if (m.includes("invalid login")) return "Wrong email or password.";
  if (m.includes("already registered") || m.includes("already been registered")) return "That email already has an account. Log in instead.";
  if (m.includes("password should") || m.includes("weak")) return "Use a longer password (at least 6 characters).";
  if (m.includes("rate limit")) return "Too many tries. Wait a few minutes and try again.";
  if (m.includes("not confirmed")) return "Please confirm your email first (check your inbox).";
  if (m.includes("valid email") || m.includes("invalid email")) return "That email address does not look right.";
  return raw || "Something went wrong. Try again.";
}

async function authCall(path, body, token) {
  const headers = { "Content-Type": "application/json", apikey: APP_CONFIG.supabaseKey };
  if (token) headers.Authorization = "Bearer " + token;
  let response;
  try {
    response = await fetch(APP_CONFIG.supabaseUrl + "/auth/v1/" + path, { method: "POST", headers: headers, body: JSON.stringify(body || {}) });
  } catch (error) {
    throw new Error("Cannot reach the login service. Check your internet.");
  }
  let data = {};
  try { data = await response.json(); } catch (error) { data = {}; }
  if (!response.ok) { const err = new Error(friendlyAuthError(data)); err.status = response.status; throw err; }
  return data;
}

function sessionFromResponse(data, fallbackName) {
  const user = data.user || {};
  const meta = user.user_metadata || {};
  return {
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    expires_at: Date.now() + (Number(data.expires_in) || 3600) * 1000,
    user: { id: user.id, email: user.email, name: meta.name || meta.full_name || fallbackName || "" }
  };
}

async function authSignUp(name, email, password) {
  // The link in the confirmation email must come back to THIS app's login page (not the bare github.io address)
  const back = APP_CONFIG.loginPageUrl || (location.origin + location.pathname.replace(/[^\/]*$/, "") + "login.html");
  const data = await authCall("signup?redirect_to=" + encodeURIComponent(back), { email: email, password: password, data: { name: name } });
  if (!data.access_token) return { needsConfirm: true };       // the project asks for email confirmation first
  const session = sessionFromResponse(data, name);
  saveSession(session);
  return { session: session };
}

// Sends the confirmation email again (Supabase allows one per minute for the same address)
async function authResend(email) {
  const back = APP_CONFIG.loginPageUrl || (location.origin + location.pathname.replace(/[^\/]*$/, "") + "login.html");
  await authCall("resend?redirect_to=" + encodeURIComponent(back), { type: "signup", email: email });
}

async function authLogIn(email, password) {
  const data = await authCall("token?grant_type=password", { email: email, password: password });
  const session = sessionFromResponse(data);
  saveSession(session);
  return session;
}

// Forgot password: Supabase emails a link that opens the reset page
async function authRecover(email) {
  const redirect = APP_CONFIG.resetPageUrl || (location.origin + location.pathname.replace(/[^\/]*$/, "") + "reset.html");
  const headers = { "Content-Type": "application/json", apikey: APP_CONFIG.supabaseKey };
  let response;
  try {
    response = await fetch(APP_CONFIG.supabaseUrl + "/auth/v1/recover?redirect_to=" + encodeURIComponent(redirect), { method: "POST", headers: headers, body: JSON.stringify({ email: email }) });
  } catch (error) { throw new Error("Cannot reach the login service. Check your internet."); }
  if (!response.ok) {
    let data = {}; try { data = await response.json(); } catch (e) { /* ignore */ }
    throw new Error(friendlyAuthError(data));
  }
}

// Used by the reset page: sets a new password with the one-time pass from the email link
async function authSetPassword(newPassword, token) {
  let response;
  try {
    response = await fetch(APP_CONFIG.supabaseUrl + "/auth/v1/user", { method: "PUT", headers: { "Content-Type": "application/json", apikey: APP_CONFIG.supabaseKey, Authorization: "Bearer " + token }, body: JSON.stringify({ password: newPassword }) });
  } catch (error) { throw new Error("Cannot reach the login service. Check your internet."); }
  let data = {}; try { data = await response.json(); } catch (e) { /* ignore */ }
  if (!response.ok) throw new Error(friendlyAuthError(data));
  return data;
}

// "Continue with Google": sends the person to Google through Supabase, which brings them back to login.html.
// (Needs the Google provider switched on in Supabase, see the setup steps.)
function authGoogle(nextPageName) {
  if (!accountsReady()) throw new Error("Accounts are not set up yet.");
  try { sessionStorage.setItem("noveda_next", nextPageName || "generate.html"); } catch (error) { /* fine */ }
  const back = location.origin + location.pathname.replace(/[^\/]*$/, "") + "login.html";
  location.href = APP_CONFIG.supabaseUrl + "/auth/v1/authorize?provider=google&redirect_to=" + encodeURIComponent(back);
}

// "Continue where you stopped" belongs to ONE account: forget it when the account changes
function forgetLastCourse() {
  try {
    ["currentLesson", "bigQuiz", "examCards", "methodCards"].forEach(function (k) { sessionStorage.removeItem(k); });
  } catch (error) { /* fine */ }
  try {
    const id = localStorage.getItem("lastDocId");
    if (id) localStorage.removeItem("lastTopic:" + id);
    localStorage.removeItem("lastDocId");
  } catch (error) { /* fine */ }
}

// The ids of the courses that really belong to whoever is using the app now (account list, or this browser's list for a guest).
// Returns null when the server cannot be reached, so a bad network never locks anybody out.
async function myDocIdsNow() {
  if (!getSession()) return getMyDocIds();
  try {
    const response = await apiFetch("/api/mydocs");
    if (!response.ok) return null;
    const data = await response.json();
    return (data.docs || []).map(function (d) { return d.docId; });
  } catch (error) { return null; }
}

// True (and the browser forgets it) when a saved course/lesson is NOT in this person's list any more.
async function courseIsStale(docId) {
  if (!docId) return false;
  const ids = await myDocIdsNow();
  if (ids === null) return false;
  if (ids.indexOf(docId) === -1) { forgetLastCourse(); return true; }
  return false;
}

// Asks "How was your experience?" (rating buttons, Skip) and THEN logs out. Always logs out, whatever they choose.
function logOutWithFeedback(goTo) {
  return new Promise(function (resolve) {
    const finish = async function () {
      wrap.remove();
      try { await authLogOut(); } catch (error) { /* fine */ }
      if (goTo) window.location.href = goTo; else window.location.reload();
      resolve();
    };
    const wrap = document.createElement("div");
    wrap.setAttribute("role", "dialog"); wrap.setAttribute("aria-modal", "true");
    wrap.style.cssText = "position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;padding:18px;background:rgba(8,12,30,.6);font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif";
    const card = document.createElement("div");
    card.style.cssText = "width:min(360px,100%);background:var(--card,#fff);color:var(--ink,#1c2340);border-radius:20px;padding:22px 20px;box-shadow:0 20px 50px rgba(0,0,0,.35);text-align:center";
    const h = document.createElement("h2"); h.textContent = "How was your experience?"; h.style.cssText = "margin:0 0 6px;font-size:1.2rem";
    const p = document.createElement("p"); p.textContent = "One tap helps us make Edovion better for NOUN students."; p.style.cssText = "margin:0 0 16px;font-size:.92rem;opacity:.75";
    const row = document.createElement("div"); row.style.cssText = "display:flex;justify-content:space-between;gap:6px;margin-bottom:16px";
    [["\u{1F61E}", "Bad"], ["\u{1F615}", "Not great"], ["\u{1F642}", "Okay"], ["\u{1F60A}", "Good"], ["\u{1F929}", "Great"]].forEach(function (f, i) {
      const b = document.createElement("button"); b.type = "button";
      b.innerHTML = '<span style="font-size:1.9rem;display:block;line-height:1.1">' + f[0] + '</span><small style="font-size:.7rem;opacity:.7">' + f[1] + '</small>';
      b.style.cssText = "flex:1;border:1.5px solid var(--line,#dfe3f5);background:transparent;color:inherit;border-radius:14px;padding:10px 2px;cursor:pointer";
      b.addEventListener("click", function () {
        if (window.trackEvent) window.trackEvent("rate" + (i + 1));
        row.remove(); p.textContent = "Thank you! Your answer was saved.";
        const fb = window.APP_CONFIG && window.APP_CONFIG.feedbackUrl;
        if (fb) { const a = document.createElement("a"); a.href = fb; a.target = "_blank"; a.rel = "noopener"; a.textContent = "Tell us more (1 minute)"; a.style.cssText = "display:block;margin:0 0 12px;color:var(--accent,#4a5bff);font-weight:600"; card.insertBefore(a, skip); }
        skip.textContent = "Log out";
      });
      row.append(b);
    });
    const skip = document.createElement("button"); skip.type = "button"; skip.textContent = "Skip and log out";
    skip.style.cssText = "width:100%;border:none;background:var(--accent,#4a5bff);color:#fff;border-radius:12px;padding:12px;font:inherit;font-weight:700;cursor:pointer";
    skip.addEventListener("click", finish);
    card.append(h, p, row, skip); wrap.append(card); document.body.append(wrap);
  });
}

async function authLogOut() {
  const session = getSession();
  clearSession();
  clearLocalGuestData();            // the next person on this browser starts clean
  forgetLastCourse();
  if (session && session.access_token) { try { await authCall("logout", {}, session.access_token); } catch (error) { /* fine */ } }
}

// The login pass, renewed automatically when it is about to run out
async function getAccessToken() {
  const session = getSession();
  if (!session || !session.access_token) return "";
  if (session.expires_at - Date.now() > 60000) return session.access_token;
  try {
    const data = await authCall("token?grant_type=refresh_token", { refresh_token: session.refresh_token });
    const fresh = sessionFromResponse(data, session.user && session.user.name);
    if (!fresh.user.name && session.user) fresh.user.name = session.user.name;
    saveSession(fresh);
    return fresh.access_token;
  } catch (error) {
    if (error.status === 400 || error.status === 401) clearSession();   // the login ended: back to guest
    return session.access_token;
  }
}

// The little bar at the top of a page: "Signed in as Jay [Log out]" or the guest note
function renderAccountBar(container) {
  if (!container || !accountsReady()) return;
  container.replaceChildren();
  const session = getSession();
  const text = document.createElement("span");
  if (session && session.user) {
    text.textContent = "Signed in as " + (session.user.name || session.user.email) + ". Your PDFs and progress are saved to your account.";
    const out = document.createElement("button");
    out.type = "button"; out.className = "account-link"; out.textContent = "Log out";
    out.addEventListener("click", function () { logOutWithFeedback(); });
    container.append(text, out);
  } else {
    text.textContent = "You are browsing as a guest. Create a free account to upload, learn and practise.";
    const link = document.createElement("a");
    link.className = "account-link"; link.href = "login.html?mode=signup"; link.textContent = "Create free account";
    const link2 = document.createElement("a");
    link2.className = "account-link"; link2.href = "login.html"; link2.textContent = "Log in";
    container.append(text, link, link2);
  }
  container.hidden = false;
}

// Forget the documents and progress markers kept in THIS browser (the guest list)
function clearLocalGuestData() {
  try {
    getMyDocIds().forEach(function (id) { localStorage.removeItem(doneKey(id)); });
    localStorage.removeItem(MY_DOCS_KEY);
  } catch (error) { /* ignore */ }
}

// A guest just logged in: move the documents and progress this browser had into the account.
// Afterwards the browser forgets them, so they belong to THIS account only.
async function claimGuestData() {
  const ids = getMyDocIds();
  if (ids.length === 0) return;
  const done = {};
  ids.forEach(function (id) { done[id] = getDone(id); });
  try {
    await postJson("/api/mydocs/claim", { ids: ids, done: done });
    clearLocalGuestData();
  } catch (error) { /* they stay in this browser, and are tried again at the next login */ }
}

// ---- THE ACCESS-CODE BOX ----
// Our own small box, not the browser's window.prompt(). The native box often leaves the Android
// keyboard stuck open, and then the Back arrow leaves the site. Ours is part of the page:
// after OK we blur the input (this closes the keyboard) and remove the box.
// Requests that ask at the same moment share ONE box.
let accessCodeBox = null;
function askAccessCode() {
  if (accessCodeBox) return accessCodeBox;
  accessCodeBox = new Promise(function (resolve) {
    const wrap = document.createElement("div");
    wrap.setAttribute("role", "dialog");
    wrap.setAttribute("aria-modal", "true");
    wrap.style.cssText = "position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;padding:18px;background:rgba(8,12,30,.6);font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif";
    const card = document.createElement("form");
    card.style.cssText = "width:min(360px,100%);background:var(--card,#fff);color:var(--ink,#1c2340);border-radius:18px;padding:20px;box-shadow:0 20px 50px rgba(0,0,0,.35)";
    const title = document.createElement("h2");
    title.textContent = "Enter the access code";
    title.style.cssText = "margin:0 0 6px;font-size:1.15rem";
    const note = document.createElement("p");
    note.textContent = "Edovion is private for now. Type the code you were given.";
    note.style.cssText = "margin:0 0 14px;font-size:.92rem;opacity:.75;line-height:1.4";
    const input = document.createElement("input");
    input.type = "text"; input.autocomplete = "off"; input.autocapitalize = "none"; input.spellcheck = false;
    input.setAttribute("enterkeyhint", "done"); input.setAttribute("aria-label", "Access code");
    input.style.cssText = "width:100%;box-sizing:border-box;padding:12px 14px;font-size:1.05rem;border-radius:12px;border:2px solid #8a9bff;background:transparent;color:inherit;outline:none";
    const row = document.createElement("div");
    row.style.cssText = "display:flex;gap:10px;justify-content:flex-end;margin-top:16px";
    const cancel = document.createElement("button");
    cancel.type = "button"; cancel.textContent = "Cancel";
    cancel.style.cssText = "padding:11px 16px;border-radius:12px;border:1px solid rgba(128,128,150,.45);background:transparent;color:inherit;font:inherit;font-weight:600";
    const ok = document.createElement("button");
    ok.type = "submit"; ok.textContent = "OK";
    ok.style.cssText = "padding:11px 22px;border-radius:12px;border:0;background:linear-gradient(90deg,#4f63e6,#7b5ce6);color:#fff;font:inherit;font-weight:700";
    row.append(cancel, ok);
    card.append(title, note, input, row);
    wrap.append(card);
    function finish(value) {
      try { input.blur(); } catch (e) { /* fine */ }
      try { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); } catch (e) { /* fine */ }
      wrap.remove();
      accessCodeBox = null;
      resolve(value);
    }
    card.addEventListener("submit", function (ev) { ev.preventDefault(); finish(input.value.trim() || null); });
    cancel.addEventListener("click", function () { finish(null); });
    document.body.append(wrap);
    setTimeout(function () { try { input.focus(); } catch (e) { /* fine */ } }, 50);
  });
  return accessCodeBox;
}

// ---- WHICH ACTIONS NEED AN ACCOUNT ----
// Everything that calls the AI (and so costs money). Browsing, reading saved lessons and the sample stay open.
const NEEDS_ACCOUNT = ["/api/upload", "/api/lesson", "/api/ask", "/api/solve", "/api/cards", "/api/methods", "/api/quiz", "/api/voice", "/api/tts"];

// ---- THE "CREATE FREE ACCOUNT" POP-UP ----
// Shown when a guest taps an action, and once when a guest opens Home. "Later" closes it.
let signupBox = null;
function showSignupPrompt(reason) {
  if (signupBox || !accountsReady() || getSession()) return;
  const wrap = document.createElement("div");
  signupBox = wrap;
  wrap.setAttribute("role", "dialog");
  wrap.setAttribute("aria-modal", "true");
  wrap.style.cssText = "position:fixed;inset:0;z-index:99998;display:flex;align-items:center;justify-content:center;padding:18px;background:rgba(8,12,30,.62);font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif";
  const card = document.createElement("div");
  card.style.cssText = "width:min(380px,100%);background:var(--card,#fff);color:var(--ink,#1c2340);border-radius:18px;padding:22px;box-shadow:0 20px 50px rgba(0,0,0,.35)";
  const title = document.createElement("h2");
  title.style.cssText = "margin:0 0 6px;font-size:1.2rem";
  title.textContent = reason === "expired" ? "Please log in again" : (reason === "action" ? "Create a free account to continue" : "Welcome to Edovion");
  const note = document.createElement("p");
  note.style.cssText = "margin:0 0 16px;font-size:.95rem;opacity:.8;line-height:1.45";
  note.textContent = reason === "expired" ? "Your login ended. Log in to carry on where you stopped."
    : "It's free to start. An account saves your courses and progress, and works on any phone or computer.";
  const page = encodeURIComponent((location.pathname.split("/").pop() || "generate.html") + location.search);
  function button(label, href, primary) {
    const a = document.createElement("a");
    a.href = href; a.textContent = label;
    a.style.cssText = "display:block;text-align:center;text-decoration:none;padding:12px 16px;border-radius:12px;font-weight:700;font-size:1rem;margin-top:10px;" +
      (primary ? "background:linear-gradient(90deg,#4f63e6,#7b5ce6);color:#fff;border:0" : "background:transparent;color:inherit;border:1px solid rgba(128,128,150,.45)");
    return a;
  }
  const later = document.createElement("button");
  later.type = "button"; later.textContent = "Later";
  later.style.cssText = "display:block;width:100%;margin-top:10px;padding:10px;background:transparent;border:0;color:inherit;opacity:.7;font:inherit;font-weight:600;cursor:pointer";
  function close() { wrap.remove(); signupBox = null; }
  later.addEventListener("click", close);
  wrap.addEventListener("click", function (e) { if (e.target === wrap) close(); });
  card.append(title, note, button("Create free account", "login.html?mode=signup&next=" + page, true), button("Log in", "login.html?next=" + page, false), later);
  wrap.append(card);
  document.body.append(wrap);
}

// Home calls this: a gentle welcome pop-up, once per visit, for guests only (after the quick tour is done)
function maybeWelcomePrompt() {
  try {
    if (getSession() || !accountsReady()) return;
    if (localStorage.getItem("noveda_tour_done") !== "1") return;     // the tour runs first on a brand-new device
    if (sessionStorage.getItem("noveda_welcome_shown")) return;
    sessionStorage.setItem("noveda_welcome_shown", "1");
  } catch (e) { return; }
  setTimeout(function () { showSignupPrompt("welcome"); }, 1200);
}

// fetch() for our server. It adds the access code, and if the server asks for the
// code (or the saved one is wrong) it asks the learner to type it once, then tries again.
async function apiFetch(path, options) {
  options = options || {};
  // Actions that use the AI need an account. Guests can still look around the whole site.
  const isAction = String(options.method || "GET").toUpperCase() === "POST" && NEEDS_ACCOUNT.some(function (p) { return path === p || path.indexOf(p + "?") === 0; });
  if (isAction && accountsReady() && !getSession()) {
    showSignupPrompt("action");
    return new Response(JSON.stringify({ error: "Please create a free account (or log in) to do this.", needLogin: true }), { status: 403, headers: { "Content-Type": "application/json" } });
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    let code = "";
    try { code = localStorage.getItem(ACCESS_CODE_KEY) || ""; } catch (error) { code = ""; }

    const token = await getAccessToken();
    const deviceId = getDeviceId();
    const headers = Object.assign({}, options.headers, code ? { "x-access-code": code } : {}, token ? { Authorization: "Bearer " + token } : {}, deviceId ? { "x-device-id": deviceId } : {});
    const response = await fetch(SERVER_URL + path, Object.assign({}, options, { headers: headers }));

    if (response.status === 403) {
      try { const info = await response.clone().json(); if (info && info.needLogin) { clearSession(); showSignupPrompt("expired"); } } catch (e) { /* not our message */ }
    }
    if (response.status !== 401) return response;

    // 401 can mean two things. Only "needCode" means the server wants an access code.
    // Anything else (for example "Log in first" after a login ran out) must NOT show the access-code box.
    let wantsCode = false;
    try { const info401 = await response.clone().json(); wantsCode = Boolean(info401 && info401.needCode); } catch (e) { wantsCode = false; }
    if (!wantsCode) {
      if (getSession()) { clearSession(); showSignupPrompt("expired"); }   // the login ran out: ask to log in again
      return response;
    }
    if (window.trackEvent) window.trackEvent("code_prompt");
    const typed = await askAccessCode();   // our own box: the browser prompt() leaves the phone keyboard stuck
    if (!typed) return response;                       // cancelled: give back the 401
    try { localStorage.setItem(ACCESS_CODE_KEY, typed.trim()); } catch (error) { /* ignore */ }
    if (window.trackEvent) window.trackEvent("code_entered");
  }
  return fetch(SERVER_URL + path, options);
}

// When the pages are online the free server sleeps. Knocking on it as soon as a page
// opens starts waking it up, so it is ready sooner when you press a button.
if (!IS_LOCAL) {
  fetch(SERVER_URL + "/api/health").catch(function () { /* ignore */ });
}

// Sends JSON to our server. If the server says something went wrong,
// this throws an Error with the friendly message the server wrote.
async function postJson(path, body) {
  let response;
  try {
    response = await apiFetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
  } catch (error) {
    // fetch itself failed: the server is not running or not reachable
    throw new Error(IS_LOCAL
      ? "Cannot reach the server. Is it running? (npm start in the server folder)"
      : (navigator.onLine === false
          ? "No internet connection. Check your network (data or Wi-Fi), then try again."
          : "Could not reach Edovion. Check that your network is working. If it is, the server may be waking up: wait one minute and try again."));
  }

  let data = {};
  try {
    data = await response.json();
  } catch (error) {
    data = {};
  }
  if (!response.ok) {
    throw new Error(data.error || "Something went wrong (" + response.status + ").");
  }
  return data;
}

// Shows "label... 12s" and counts up every second. Returns a function that stops it.
function startWaitTimer(show, label) {
  let seconds = 0;
  show(label + "... 0s");
  const timer = setInterval(function () {
    seconds++;
    let more = "";
    if (seconds >= 60) more = " This is taking longer than usual. The AI is busy, so Edovion is switching to a backup. Please keep this page open.";
    else if (seconds >= 30) more = " Still working. Busy times can take up to 2 minutes.";
    else if (seconds >= 12) more = " Still working. Longer material takes longer.";
    show(label + "... " + seconds + "s." + more);
  }, 1000);
  return function stop() { clearInterval(timer); };
}


/* =========================================================
   MY DOCUMENTS and DONE MARKERS (kept in THIS browser only)
   - myDocs: the documents this browser uploaded. The home page lists only these,
     so a friend using the same server never sees your material.
   - done markers: which topics you have already generated a lesson for,
     so the contents page can show them dimmed.
   ========================================================= */
const MY_DOCS_KEY = "myDocs";

function getMyDocIds() {
  try { return JSON.parse(localStorage.getItem(MY_DOCS_KEY) || "[]"); } catch (error) { return []; }
}

function rememberDoc(docId) {
  // Logged in: the account keeps the list on the server, so this browser must not keep one
  // (otherwise the next person to log in here would get these documents too).
  if (getSession()) return;
  try {
    const ids = getMyDocIds().filter(function (id) { return id !== docId; });
    ids.unshift(docId);                                    // newest first
    localStorage.setItem(MY_DOCS_KEY, JSON.stringify(ids.slice(0, 50)));
  } catch (error) { /* not saving is fine */ }
}

function doneKey(docId) { return "lecturerDone:" + docId; }

function getDone(docId) {
  try { return JSON.parse(localStorage.getItem(doneKey(docId)) || "[]"); } catch (error) { return []; }
}

function markDone(docId, sectionId) {
  try {
    const done = getDone(docId);
    if (!done.includes(sectionId)) {
      done.push(sectionId);
      localStorage.setItem(doneKey(docId), JSON.stringify(done));
    }
  } catch (error) { /* not saving is fine */ }
  // Logged in: also save it to the account, so it follows you to any phone or computer
  if (getSession()) {
    apiFetch("/api/progress", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ docId: docId, sectionIds: [sectionId] })
    }).catch(function () { /* the local copy is still there */ });
  }
}

// The done list to show: from the account when logged in, from this browser for guests
async function getDoneAsync(docId) {
  const local = getDone(docId);
  if (!getSession()) return local;
  try {
    const response = await apiFetch("/api/progress/" + encodeURIComponent(docId));
    if (!response.ok) return local;
    return (await response.json()).done || [];
  } catch (error) { return local; }
}

// The X button: take a document out of MY list (the shared copy stays for other people)
async function removeMyDoc(docId) {
  try {
    const ids = getMyDocIds().filter(function (id) { return id !== docId; });
    localStorage.setItem(MY_DOCS_KEY, JSON.stringify(ids));
    localStorage.removeItem(doneKey(docId));
  } catch (error) { /* ignore */ }
  if (getSession()) {
    const response = await apiFetch("/api/mydocs/" + encodeURIComponent(docId), { method: "DELETE" });
    if (!response.ok) throw new Error("Could not remove it. Try again.");
  }
  // If it was the course "Continue where you stopped" and the classroom pointed at, forget those too
  try {
    let lessonDoc = "";
    try { lessonDoc = (JSON.parse(sessionStorage.getItem("currentLesson") || "null") || {}).docId || ""; } catch (e) { /* fine */ }
    if (localStorage.getItem("lastDocId") === docId || lessonDoc === docId) forgetLastCourse();
    localStorage.removeItem("lastTopic:" + docId);
  } catch (error) { /* fine */ }
}

/* =========================================================
   ASKING FOR ONE TOPIC'S LESSON
   entry    = { sectionId, part, title }
   position = "only" | "first" | "middle" | "last"  (a unit is several topic lessons in a row)
   prefs    = { level, difficulty, approach }
   ========================================================= */
async function fetchTopicLesson(docId, entry, position, prefs) {
  const lesson = await postJson("/api/lesson", {
    docId: docId,
    sectionId: entry.sectionId,
    scope: "own",
    part: entry.part,
    position: position,
    level: prefs.level,
    difficulty: prefs.difficulty,
    approach: prefs.approach
  });
  markDone(docId, entry.sectionId);
  return lesson;
}
