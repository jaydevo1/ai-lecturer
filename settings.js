/* =========================================================
   SETTINGS PAGE (settings.js)
   Account (name, email, log out), today's use and the welcome trial, colour mode, help.
   common.js provides: getSession, authLogOut, apiFetch, accountsReady
   ========================================================= */
const accountBody = document.getElementById("accountBody");

// ---- account ----
function row(label, value) {
  const r = document.createElement("div");
  r.className = "set-row";
  const l = document.createElement("span"); l.textContent = label;
  const v = document.createElement("span"); v.textContent = value; v.style.wordBreak = "break-all"; v.style.textAlign = "right";
  r.append(l, v);
  return r;
}
function link(label, href, primary) {
  const a = document.createElement("a");
  a.className = "set-btn" + (primary ? " primary" : ""); a.href = href; a.textContent = label;
  return a;
}

const session = getSession();
if (session && session.user) {
  accountBody.append(row("Name", session.user.name || "(not set)"), row("Email", session.user.email || ""));
  const out = document.createElement("button");
  out.type = "button"; out.className = "set-btn danger"; out.textContent = "Log out";
  out.addEventListener("click", async function () {
    out.disabled = true;
    try { await authLogOut(); } catch (e) { /* fine */ }
    window.location.href = "generate.html";
  });
  accountBody.append(out);
  loadUsage();
} else {
  const p = document.createElement("p");
  p.className = "hint";
  p.textContent = "You are browsing as a guest. A free account saves your courses and progress on every phone and computer.";
  accountBody.append(p, link("Create free account", "login.html?mode=signup&next=settings.html", true), link("Log in", "login.html?next=settings.html", false));
}

// ---- today's use ----
const NAMES = { lesson: "New lessons", ask: "Questions to the lecturer", quiz: "Quizzes", cards: "Summary cards", methods: "Method cards", upload: "Course uploads", solve: "TMA helper sessions", exam: "Exam practices" };
async function loadUsage() {
  try {
    const response = await apiFetch("/api/usage");
    if (!response.ok) return;
    const data = await response.json();
    const list = document.getElementById("usageList");
    list.replaceChildren();
    if (!data.limits) {
      const p = document.createElement("p");
      p.textContent = "No daily limits on this account.";
      list.append(p);
    } else {
      Object.keys(NAMES).forEach(function (key) {
        if (typeof data.limits[key] !== "number") return;
        const used = (data.used && data.used[key]) || 0;
        const left = Math.max(0, data.limits[key] - used);
        const r = document.createElement("div");
        r.className = "set-row";
        const name = document.createElement("span"); name.textContent = NAMES[key];
        const val = document.createElement("span"); val.textContent = left + " of " + data.limits[key] + " left";
        r.append(name, val);
        list.append(r);
      });
    }
    if (data.trial && data.trial.active) {
      const t = document.getElementById("trialNote");
      t.textContent = "Welcome trial: higher daily limits for " + data.trial.daysLeft + " more day" + (data.trial.daysLeft === 1 ? "" : "s") + ".";
      t.hidden = false;
    }
    document.getElementById("usageHint").textContent = "Limits reset at midnight (Nigeria time). Lessons and quizzes that were already made before are free to open again.";
    document.getElementById("usageCard").hidden = false;
  } catch (error) { /* the card just stays hidden */ }
}

// ---- appearance ----
function paintMode() {
  const dark = document.documentElement.getAttribute("data-theme") === "dark";
  document.getElementById("darkBtn").classList.toggle("is-on", dark);
  document.getElementById("lightBtn").classList.toggle("is-on", !dark);
}
function setMode(mode) {
  document.documentElement.setAttribute("data-theme", mode);
  try { localStorage.setItem("lecturerTheme", mode); } catch (e) { /* fine */ }
  paintMode();
}
document.getElementById("lightBtn").addEventListener("click", function () { setMode("light"); });
document.getElementById("darkBtn").addEventListener("click", function () { setMode("dark"); });
paintMode();

// ---- help ----
const fb = window.APP_CONFIG && window.APP_CONFIG.feedbackUrl;
if (fb) { const a = document.getElementById("feedbackLink"); a.href = fb; a.hidden = false; }
