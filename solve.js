/* =========================================================
   TMA HELPER PAGE (solve.js)
   Up to 10 screenshots (shared from the phone, or chosen here) or typed text + one of your courses
   -> POST /api/solve -> a quick "answers at a glance" row (tap one to jump to its explanation),
      then a card per question: the answer, how it is known, the reason, and where it is in your material.
   common.js provides: apiFetch, postJson, startWaitTimer, getMyDocIds
   ========================================================= */
const $ = function (id) { return document.getElementById(id); };
function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; }

const MAX_SHOTS = 10;
let shots = [];               // [{ mimeType, data, url, key }]   key = its place in the saved list (see sw.js)
const QUEUE = "noveda-shared-shot";

const BASIS = {
  material:  { label: "From your material", cls: "b-material", chip: "c-green", tag: "material" },
  inferred:  { label: "Based on your material", cls: "b-inferred", chip: "c-green", tag: "material" },
  web:       { label: "Could not find this in your material. Confirmed online", cls: "b-web", chip: "c-orange", tag: "online" },
  general:   { label: "Could not find this in your material. Answered from general knowledge", cls: "b-general", chip: "c-orange", tag: "outside" },
  worked:    { label: "Worked out step by step", cls: "b-material", chip: "c-green", tag: "worked" },
  uncertain: { label: "Could not find this in your material. Best guess", cls: "b-uncertain", chip: "c-orange c-dash", tag: "guess" }
};

/* ---------- courses ---------- */
async function loadCourses() {
  let docs = [];
  try {
    let ok = false;
    if (typeof getSession === "function" && getSession()) {
      const r = await apiFetch("/api/mydocs");
      if (r.ok) { docs = (await r.json()).docs || []; ok = true; }
    }
    if (!ok) {
      const all = await apiFetch("/api/docs");
      if (all.ok) docs = (await all.json()).docs || [];
      else {
        const ids = getMyDocIds();
        if (ids.length) {
          const r = await apiFetch("/api/docs/status", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids: ids }) });
          if (r.ok) docs = (await r.json()).docs || [];
        }
      }
    }
  } catch (e) { console.error(e); }
  return docs;
}
function addCourseOption(d, select) {
  const o = el("option", "", d.courseTitle || d.name); o.value = d.docId;
  $("course").append(o);
  if (select) $("course").value = d.docId;
}
const coursesReady = (async function () {
  const docs = await loadCourses();
  const sel = $("course");
  if (!docs.length) { sel.hidden = true; $("courseNote").textContent = "No course yet. Upload your course below."; return false; }
  let last = ""; try { last = localStorage.getItem("lastDocId") || ""; } catch (e) { /* fine */ }
  docs.forEach(function (d) { addCourseOption(d, d.docId === last); });
  return true;
})();

/* ---------- upload a course here (same as the Exam page) ---------- */
const MAX_BYTES = 14 * 1024 * 1024, MAX_IMAGES = 6;
function readB64(file) {
  return new Promise(function (resolve, reject) {
    const r = new FileReader();
    r.onload = function () { resolve(String(r.result).split(",")[1] || ""); };
    r.onerror = function () { reject(new Error("Could not read " + file.name)); };
    r.readAsDataURL(file);
  });
}
async function uploadCourse(files) {
  const note = $("uploadNote");
  const isPdf = function (f) { return f.type === "application/pdf" || /\.pdf$/i.test(f.name); };
  const isImg = function (f) { return /^image\/(png|jpeg|webp)$/.test(f.type); };
  if (files.reduce(function (s, f) { return s + f.size; }, 0) > MAX_BYTES) { note.textContent = "These files are too big (limit about 14 MB in total)."; return; }
  if (!((files.length === 1 && isPdf(files[0])) || (files.every(isImg) && files.length <= MAX_IMAGES))) {
    note.textContent = "Choose ONE PDF, or up to " + MAX_IMAGES + " photos (PNG, JPG, WEBP). Do not mix them."; return;
  }
  const label = files[0].name.replace(/\.[^.]+$/, "");
  $("uploadBtn").classList.add("is-wait");
  note.textContent = "Preparing \u201C" + label + "\u201D in the background... you can wait here.";
  try {
    const payload = [];
    for (const f of files) payload.push({ name: f.name, mimeType: isPdf(f) ? "application/pdf" : f.type, data: await readB64(f) });
    const result = await postJson("/api/upload", { files: payload });
    try { rememberDoc(result.docId); } catch (e) { /* fine */ }
    if (window.trackEvent) window.trackEvent("upload");
    $("course").hidden = false;
    addCourseOption({ docId: result.docId, courseTitle: result.courseTitle || label }, true);
    try { localStorage.setItem("lastDocId", result.docId); } catch (e) { /* fine */ }
    note.textContent = "Ready. \u201C" + (result.courseTitle || label) + "\u201D is chosen.";
  } catch (error) {
    console.error(error);
    note.textContent = "Could not prepare that file: " + error.message;
  } finally { $("uploadBtn").classList.remove("is-wait"); }
}
$("courseFile").addEventListener("change", function () { const fs = Array.from($("courseFile").files); $("courseFile").value = ""; if (fs.length) uploadCourse(fs); });

/* ---------- the screenshots ---------- */
function drawThumbs() {
  const box = $("thumbs");
  box.textContent = "";
  shots.forEach(function (s, i) {
    const t = el("div", "sv-thumb");
    const img = el("img"); img.src = s.url; img.alt = "Screenshot " + (i + 1);
    const x = el("button", "", "×"); x.type = "button"; x.setAttribute("aria-label", "Remove");
    x.addEventListener("click", function () { const gone = shots.splice(i, 1)[0]; if (gone && gone.key && "caches" in window) caches.open(QUEUE).then(function (c) { c.delete(gone.key); }); drawThumbs(); });
    t.append(img, x); box.append(t);
  });
  $("pickBtn").hidden = shots.length >= MAX_SHOTS;
}
// shrink big phone screenshots: faster to send, same readable text
function prepare(blob, key) {
  return new Promise(function (resolve, reject) {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = function () {
      const max = 1600, scale = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement("canvas");
      c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      const dataUrl = c.toDataURL("image/jpeg", 0.85);
      shots.push({ mimeType: "image/jpeg", data: dataUrl.split(",")[1], url: dataUrl, key: key || "" });
      resolve();
    };
    img.onerror = function () { URL.revokeObjectURL(url); reject(new Error("Could not open that picture.")); };
    img.src = url;
  });
}
async function addFiles(files) {
  for (const f of files) {
    if (shots.length >= MAX_SHOTS) { $("status").textContent = "Up to " + MAX_SHOTS + " screenshots at a time."; break; }
    try { await prepare(f); } catch (e) { $("status").textContent = e.message; }
  }
  drawThumbs();
}
$("file").addEventListener("change", function () { const fs = Array.from($("file").files); $("file").value = ""; addFiles(fs); });

// Collect mode: every screenshot shared from the phone's Share menu was saved in a list by sw.js.
// They are waiting here. "?go=1" (the button on the "Added" page) starts the answers at once.
(async function () {
  if (!("caches" in window)) return;
  try {
    const cache = await caches.open(QUEUE);
    const keys = (await cache.keys()).map(function (r) { return r.url; }).sort();
    for (const k of keys) { if (shots.length >= MAX_SHOTS) break; const r = await cache.match(k); if (r) await prepare(await r.blob(), k); }
    drawThumbs();
    if (!shots.length) return;
    $("status").textContent = shots.length + " screenshot" + (shots.length > 1 ? "s" : "") + " in your list.";
    if (/[?&]go=1/.test(location.search) && (await coursesReady) && $("course").value) ask();
  } catch (e) { console.error(e); }
})();

/* ---------- ask ---------- */
$("solveBtn").addEventListener("click", ask);
let busy = false;
async function ask() {
  if (busy) return;
  const docId = $("course").value;
  const text = $("typed").value.trim();
  if (!docId) { $("status").textContent = "Choose a course first."; return; }
  if (!shots.length && text.length < 3) { $("status").textContent = "Add screenshots or type the question."; return; }
  busy = true; $("solveBtn").disabled = true; $("cards").textContent = ""; $("glance").hidden = true;
  try { localStorage.setItem("lastDocId", docId); } catch (e) { /* fine */ }
  const stop = startWaitTimer(function (m) { $("status").textContent = m; }, shots.length > 1 ? "Reading " + shots.length + " screenshots and checking your material" : "Finding the answer in your material");
  try {
    const others = Array.from($("course").options).map(function (o) { return o.value; }).filter(function (v) { return v !== docId; });
    const body = shots.length ? { docId: docId, others: others, images: shots.map(function (s) { return { mimeType: s.mimeType, data: s.data }; }) } : { docId: docId, others: others, text: text };
    const data = await postJson("/api/solve", body);
    if ("caches" in window) { try { await caches.delete(QUEUE); } catch (e) { /* fine */ } }
    $("status").textContent = data.switchedFrom ? "These questions match \u201C" + data.course + "\u201D better than \u201C" + data.switchedFrom + "\u201D, so I used " + data.course + "." : "";
    render(data.answers || []);
  } catch (error) {
    console.error(error);
    $("status").textContent = error.message;
  } finally { stop(); busy = false; $("solveBtn").disabled = false; }
}

function pageText(src) {
  if (!src || !src.pdfPage) return "";
  if (src.printedPage && src.printedPage !== src.pdfPage) return "printed page " + src.printedPage + " (PDF page " + src.pdfPage + ")";
  return "PDF page " + src.pdfPage;
}
function shortAnswer(a) {
  if (a.optionIndex >= 0) return "ABCDEF"[a.optionIndex];
  if (!a.answer) return "?";
  return a.answer.length > 10 ? "\u2713" : a.answer;
}

function pickBasis(a) {
  if (a.basis === "worked" && a.confidence === "low") return { label: "Worked out step by step. No option matches exactly", cls: "b-general", chip: "c-orange c-dash", tag: "worked", noSuffix: true };
  return BASIS[a.basis] || BASIS.uncertain;
}
function render(answers) {
  const cards = $("cards"), glance = $("glance");
  cards.textContent = ""; glance.textContent = "";
  if (!answers.length) { $("status").textContent = "No answer came back. Try again."; return; }
  const count = {}; answers.forEach(function (a) { const t = pickBasis(a).tag; count[t] = (count[t] || 0) + 1; });
  const parts = [];
  if (count.material) parts.push(count.material + " from your material");
  if (count.worked) parts.push(count.worked + " worked out");
  if (count.online) parts.push(count.online + " confirmed online");
  if (count.outside) parts.push(count.outside + " from general knowledge");
  if (count.guess) parts.push(count.guess + " best guess");
  const wrong = (count.outside || 0) + (count.guess || 0) + (count.online || 0);
  $("status").textContent += (parts.length ? " " + parts.join(", ") + "." : "") + (wrong >= Math.ceil(answers.length / 2) && answers.length >= 3 ? " Many were not found in this course. Check that you chose the right course." : "");
  answers.forEach(function (a, i) {
    const b = pickBasis(a);
    const chip = el("button", "sv-chip " + b.chip); chip.type = "button";
    chip.append(el("span", "", (i + 1) + " \u00b7 " + shortAnswer(a)));
    glance.append(chip);

    const card = el("details", "sv-ans"); card.id = "ans" + i;
    const sum = el("summary");
    sum.append(el("span", "", (i + 1) + "."), el("span", "", a.question));
    card.append(sum);
    card.append(el("span", "sv-badge " + b.cls, b.label + (a.confidence === "low" && a.basis !== "uncertain" && !b.noSuffix ? " \u00b7 low confidence" : "")));
    if (a.options && a.options.length) {
      const opts = el("div", "sv-opts");
      a.options.forEach(function (o, k) {
        const row = el("div", "sv-opt" + (k === a.optionIndex ? " is-right" : ""));
        row.append(el("b", "", "ABCDEF"[k] + "."), el("span", "", o));
        opts.append(row);
      });
      card.append(opts);
    } else if (a.answer) {
      card.append(el("div", "sv-answer", a.answer));
    }
    if (a.working && a.working.length) {
      const w = el("div", "sv-working"); w.append(el("small", "", "Working"));
      a.working.forEach(function (l) { w.append(el("div", "", l)); });
      card.append(w);
    }
    if (a.reason) card.append(el("p", "sv-reason", a.reason));
    if (a.source) {
      const src = el("div", "sv-src");
      const where = [a.source.heading, pageText(a.source)].filter(Boolean).join(" \u00b7 ");
      src.append(el("small", "", "Where in your material" + (where ? ": " + where : "")), el("span", "", "\u201C" + a.source.quote + "\u201D"));
      card.append(src);
    }
    if (a.sources && a.sources.length) {
      const web = el("div", "sv-src sv-web");
      web.append(el("small", "", "Checked online"));
      a.sources.forEach(function (s) {
        const link = el("a", "", s.title || s.url); link.href = s.url; link.target = "_blank"; link.rel = "noopener noreferrer";
        web.append(link);
      });
      card.append(web);
    }
    cards.append(card);
    chip.addEventListener("click", function () { card.open = true; card.scrollIntoView({ behavior: "smooth", block: "start" }); });
  });
  glance.hidden = false;
  glance.scrollIntoView({ behavior: "smooth", block: "start" });
}
