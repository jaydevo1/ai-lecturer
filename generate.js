/* =========================================================
   GENERATE PAGE  (version 3)

   Two ways to start:
   A) UPLOAD a PDF or photos
        -> files are read in the browser and sent to our server (/api/upload)
        -> the server builds a contents outline and gives us a docId
        -> we open outline.html to pick a section
   B) PASTE text
        -> sent to /api/lesson, the lesson is saved in sessionStorage,
           and we open classroom.html
   common.js provides: postJson, startWaitTimer, bindPrefs
   ========================================================= */

const levelSelect = document.getElementById("levelSelect");
const difficultySelect = document.getElementById("difficultySelect");
const approachSelect = document.getElementById("approachSelect");
const getPrefs = bindPrefs(levelSelect, difficultySelect, approachSelect);

const uploadForm = document.getElementById("uploadForm");
const fileInput = document.getElementById("fileInput");
const uploadBtn = document.getElementById("uploadBtn");
const uploadStatus = document.getElementById("uploadStatus");

const lessonForm = document.getElementById("lessonForm");
const materialInput = document.getElementById("materialInput");
const generateBtn = document.getElementById("generateBtn");
const statusMsg = document.getElementById("statusMsg");

const MAX_FILES_BYTES = 14 * 1024 * 1024;   // must match the server limit
const MAX_IMAGES = 6;

function showMessage(element, message, isError) {
  element.textContent = message;
  element.classList.toggle("is-error", Boolean(isError));
}

// Reads one file and gives back its content as base64 text.
// readAsDataURL gives "data:application/pdf;base64,AAAA...", we keep what is after the comma.
function readFileAsBase64(file) {
  return new Promise(function (resolve, reject) {
    const reader = new FileReader();
    reader.onload = function () { resolve(String(reader.result).split(",")[1] || ""); };
    reader.onerror = function () { reject(new Error("Could not read the file " + file.name)); };
    reader.readAsDataURL(file);
  });
}

/* ---------- A) UPLOAD ---------- */
uploadForm.addEventListener("submit", async function (event) {
  event.preventDefault();

  const files = Array.from(fileInput.files);
  if (files.length === 0) {
    showMessage(uploadStatus, "Choose a PDF or some photos first.", true);
    return;
  }

  // Check the files in the browser first, so mistakes are caught instantly
  const isPdf = function (f) { return f.type === "application/pdf" || /\.pdf$/i.test(f.name); };
  const isImage = function (f) { return /^image\/(png|jpeg|webp)$/.test(f.type); };
  const totalBytes = files.reduce(function (sum, f) { return sum + f.size; }, 0);

  if (totalBytes > MAX_FILES_BYTES) {
    showMessage(uploadStatus, "These files are too big (limit about 14 MB in total).", true);
    return;
  }
  if (files.length === 1 && isPdf(files[0])) {
    // a single PDF is fine
  } else if (files.every(isImage)) {
    if (files.length > MAX_IMAGES) {
      showMessage(uploadStatus, "Please choose at most " + MAX_IMAGES + " photos at a time.", true);
      return;
    }
  } else {
    showMessage(uploadStatus, "Choose ONE PDF, or up to " + MAX_IMAGES + " photos (PNG, JPG, WEBP). Do not mix them.", true);
    return;
  }

  uploadBtn.disabled = true;
  const stopTimer = startWaitTimer(function (m) { showMessage(uploadStatus, m, false); }, "Reading your file and building the contents");

  try {
    const payload = [];
    for (const file of files) {
      payload.push({ name: file.name, mimeType: isPdf(file) ? "application/pdf" : file.type, data: await readFileAsBase64(file) });
    }

    const result = await postJson("/api/upload", { files: payload });

    try {
      localStorage.setItem("lastDocId", result.docId);
      rememberDoc(result.docId);                    // this browser's own list of uploads
      sessionStorage.removeItem("currentLesson");   // forget any older lesson
    } catch (storageError) {
      // fine: the docId is also put in the page address below
    }
    if (window.trackEvent) window.trackEvent("upload");
    window.location.href = "outline.html?doc=" + encodeURIComponent(result.docId);
  } catch (error) {
    console.error(error);
    showMessage(uploadStatus, error.message, true);
    uploadBtn.disabled = false;
  } finally {
    stopTimer();
  }
});

/* ---------- B) PASTE TEXT ---------- */
lessonForm.addEventListener("submit", async function (event) {
  event.preventDefault();

  generateBtn.disabled = true;
  const stopTimer = startWaitTimer(function (m) { showMessage(statusMsg, m, false); }, "Preparing your lesson");

  try {
    const prefs = getPrefs();
    const data = await postJson("/api/lesson", {
      text: materialInput.value,
      level: prefs.level,
      difficulty: prefs.difficulty,
      approach: prefs.approach
    });

    sessionStorage.setItem("currentLesson", JSON.stringify(data));
    window.location.href = "classroom.html";
  } catch (error) {
    console.error(error);
    showMessage(statusMsg, error.message, true);
    generateBtn.disabled = false;
  } finally {
    stopTimer();
  }
});


/* ---------------------------------------------------------
   YOUR SAVED MATERIAL
   Asks the server (GET /api/docs) what was uploaded before and shows a link
   to each one's contents page. If the server is off or nothing is saved,
   the card simply stays hidden.
   --------------------------------------------------------- */
async function loadSavedMaterial() {
  const card = document.getElementById("savedCard");
  const list = document.getElementById("savedList");
  try {
    let docs = [];
    let fromAccount = false;

    if (getSession()) {
      // Logged in: the server keeps MY list (it survives the server sleeping and works on any device)
      const mine = await apiFetch("/api/mydocs");
      if (mine.ok) { docs = (await mine.json()).docs || []; fromAccount = true; }
    }

    if (!fromAccount) {
      // Guest: on your own computer the server may list everything. On a shared server it will not,
      // so we ask only about the documents THIS browser uploaded.
      const all = await apiFetch("/api/docs");
      if (all.ok) {
        docs = (await all.json()).docs || [];
      } else {
        const ids = getMyDocIds();
        if (ids.length === 0) return;
        const response = await apiFetch("/api/docs/status", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ids: ids })
        });
        if (!response.ok) return;
        docs = (await response.json()).docs || [];
        docs.sort(function (a, b) { return ids.indexOf(a.docId) - ids.indexOf(b.docId); });   // newest first
      }
    }
    // "Continue where you stopped" only for a course that is really in THIS account's list
    const lastId = (function () { try { return localStorage.getItem("lastDocId") || ""; } catch (e) { return ""; } })();
    const contCard = document.getElementById("continueCard");
    const hit = docs.find(function (d) { return d.docId === lastId; });
    if (lastId && !hit) { forgetLastCourse(); if (contCard) contCard.hidden = true; }
    else if (hit && contCard) { contCard.querySelector("span").firstChild.textContent = "Continue: " + (hit.courseTitle || hit.name); }
    if (docs.length === 0) { if (contCard) contCard.hidden = true; return; }

    list.replaceChildren();
    docs.forEach(function (doc) {
      const item = document.createElement("li");
      item.className = "saved-item";

      const link = document.createElement("a");
      link.href = "outline.html?doc=" + encodeURIComponent(doc.docId);
      link.textContent = (doc.courseTitle || doc.name) + "  (" + doc.pages + " page" + (doc.pages === 1 ? "" : "s") + ")";

      // The X: remove it from MY list (nobody else's)
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "saved-x";
      remove.textContent = "\u2715";
      remove.title = "Remove from my list";
      remove.setAttribute("aria-label", "Remove " + (doc.courseTitle || doc.name) + " from my list");
      remove.addEventListener("click", async function () {
        if (!window.confirm("Remove this from your list? Your saved progress for it will be cleared.")) return;
        remove.disabled = true;
        try {
          await removeMyDoc(doc.docId);
          item.remove();
          if (list.children.length === 0) card.hidden = true;
        } catch (error) {
          remove.disabled = false;
          window.alert(error.message);
        }
      });

      item.append(link, remove);
      list.append(item);
    });
    card.hidden = false;
  } catch (error) {
    // The server is not running: say nothing here, the other buttons already explain it
  }
}

renderAccountBar(document.getElementById("accountBar"));

/* ---------- Guest hero, welcome gift and "what is left today" ---------- */
(function () {
  const loggedIn = Boolean(getSession());
  const bar = document.getElementById("accountBar");
  if (!loggedIn) {
    const hero = document.getElementById("guestHero");
    if (hero && accountsReady()) { hero.hidden = false; if (bar) bar.hidden = true; document.querySelector(".intro").hidden = true; }
    return;
  }
  if (bar) { bar.replaceChildren(); const t = document.createElement("span"); const u = getSession().user || {}; t.textContent = "Signed in as " + (u.name || u.email); const out = document.createElement("button"); out.type = "button"; out.className = "account-link"; out.textContent = "Log out"; out.addEventListener("click", function () { logOutWithFeedback(); }); bar.append(t, out); }
  apiFetch("/api/usage").then(function (r) { return r.ok ? r.json() : null; }).then(function (data) {
    if (!data || !data.limits) return;
    const left = function (k) { return Math.max(0, (data.limits[k] || 0) - ((data.used && data.used[k]) || 0)); };
    const plural = function (n, one, many) { return n + " " + (n === 1 ? one : many); };
    const card = document.getElementById("welcomeCard"), badge = document.getElementById("wcBadge"), dots = document.getElementById("wcDots"), text = document.getElementById("wcText");
    const today = plural(left("lesson"), "new lesson", "new lessons") + ", " + plural(left("exam"), "exam practice", "exam practices") + " and " + plural(left("solve"), "TMA session", "TMA sessions");
    if (data.trial && data.trial.active) {
      const total = data.trial.totalDays || 3, day = Math.min(total, Math.max(1, total - data.trial.daysLeft + 1));
      badge.textContent = "\u{1F381} Welcome gift \u00B7 Day " + day + " of " + total;
      dots.replaceChildren();
      for (let i = 1; i <= total; i++) { const d = document.createElement("i"); if (i <= day) d.className = "on"; dots.append(d); }
      text.textContent = (day === total ? "Last day of your welcome gift. After today the normal free limits apply. " : "Higher daily limits for " + plural(total - day + 1, "more day", "more days") + ". ") + "Today you can make " + today + ".";
    } else {
      badge.textContent = "Your free use today";
      dots.replaceChildren();
      text.textContent = "You can make " + today + ". Limits reset at midnight.";
    }
    card.hidden = false;
  }).catch(function () { /* the card stays hidden */ });
})();
maybeWelcomePrompt();
loadSavedMaterial();
