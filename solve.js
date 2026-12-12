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
let shots = [];               // [{ mimeType, data, url }]

const BASIS = {
  material:  { label: "From your course material", cls: "b-material" },
  inferred:  { label: "Worked out from your course material", cls: "b-inferred" },
  general:   { label: "Outside your material. Not verified", cls: "b-general" },
  uncertain: { label: "Not sure. Check it yourself", cls: "b-uncertain" }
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
const coursesReady = (async function () {
  const docs = await loadCourses();
  const sel = $("course");
  if (!docs.length) { sel.hidden = true; $("uploadLink").hidden = false; $("courseNote").textContent = "No course yet."; return false; }
  let last = ""; try { last = localStorage.getItem("lastDocId") || ""; } catch (e) { /* fine */ }
  docs.forEach(function (d) {
    const o = el("option", "", d.courseTitle || d.name); o.value = d.docId;
    if (d.docId === last) o.selected = true;
    sel.append(o);
  });
  return true;
})();

/* ---------- the screenshots ---------- */
function drawThumbs() {
  const box = $("thumbs");
  box.textContent = "";
  shots.forEach(function (s, i) {
    const t = el("div", "sv-thumb");
    const img = el("img"); img.src = s.url; img.alt = "Screenshot " + (i + 1);
    const x = el("button", "", "×"); x.type = "button"; x.setAttribute("aria-label", "Remove");
    x.addEventListener("click", function () { shots.splice(i, 1); drawThumbs(); });
    t.append(img, x); box.append(t);
  });
  $("pickBtn").hidden = shots.length >= MAX_SHOTS;
}
// shrink big phone screenshots: faster to send, same readable text
function prepare(blob) {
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
      shots.push({ mimeType: "image/jpeg", data: dataUrl.split(",")[1], url: dataUrl });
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

// screenshots shared from the phone's Share menu (caught by sw.js): they start working at once
(async function () {
  if (!/[?&]shared=1/.test(location.search) || !("caches" in window)) return;
  try {
    const cache = await caches.open("noveda-shared-shot");
    const keys = await cache.keys();
    for (const k of keys) { const r = await cache.match(k); if (r) await prepare(await r.blob()); }
    await caches.delete("noveda-shared-shot");
    drawThumbs();
    if (shots.length && (await coursesReady) && $("course").value) { $("status").textContent = shots.length + " screenshot" + (shots.length > 1 ? "s" : "") + " received. Working on it..."; ask(); }
    else if (shots.length) $("status").textContent = "Screenshots received. Choose your course, then tap Get the answers.";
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
    const body = shots.length ? { docId: docId, images: shots.map(function (s) { return { mimeType: s.mimeType, data: s.data }; }) } : { docId: docId, text: text };
    const data = await postJson("/api/solve", body);
    $("status").textContent = "";
    render(data.answers || []);
  } catch (error) {
    console.error(error);
    $("status").textContent = error.message;
  } finally { stop(); busy = false; $("solveBtn").disabled = false; }
}

function pageText(src) {
  if (!src || !src.pdfPage) return "";
  if (src.printedPage && src.printedPage !== src.pdfPage) return "printed page " + src.printedPage + " (PDF page " + src.pdfPage + ")";
  return "page " + src.pdfPage;
}
function shortAnswer(a) {
  if (a.basis === "uncertain" && a.optionIndex < 0) return "?";
  if (a.optionIndex >= 0) return "ABCDEF"[a.optionIndex];
  return a.answer.length > 10 ? "✓" : a.answer;
}

function render(answers) {
  const cards = $("cards"), glance = $("glance");
  cards.textContent = ""; glance.textContent = "";
  if (!answers.length) { $("status").textContent = "No answer came back. Try again."; return; }
  answers.forEach(function (a, i) {
    const b = BASIS[a.basis] || BASIS.uncertain;
    const chip = el("button", "sv-chip " + b.cls); chip.type = "button";
    chip.append(el("span", "", (i + 1) + " · " + shortAnswer(a)), el("small", "", a.basis === "material" ? "material" : a.basis === "inferred" ? "worked out" : a.basis === "general" ? "outside" : "not sure"));
    glance.append(chip);

    const card = el("details", "sv-ans"); card.id = "ans" + i;
    const sum = el("summary");
    sum.append(el("span", "", (i + 1) + "."), el("span", "", a.question));
    card.append(sum);
    card.append(el("span", "sv-badge " + b.cls, b.label + (a.confidence && a.basis !== "uncertain" ? " · " + a.confidence + " confidence" : "")));
    if (a.options && a.options.length) {
      const opts = el("div", "sv-opts");
      a.options.forEach(function (o, k) {
        const row = el("div", "sv-opt" + (k === a.optionIndex ? " is-right" : ""));
        row.append(el("b", "", "ABCDEF"[k] + "."), el("span", "", o));
        opts.append(row);
      });
      card.append(opts);
    }
    if (a.optionIndex < 0 && a.answer) card.append(el("div", "sv-answer", a.answer));
    if (a.reason) card.append(el("p", "sv-reason", a.reason));
    if (a.source) {
      const src = el("div", "sv-src");
      const where = [a.source.heading, pageText(a.source)].filter(Boolean).join(" · ");
      src.append(el("small", "", "Where in your material" + (where ? ": " + where : "")), el("span", "", "“" + a.source.quote + "”"));
      card.append(src);
    }
    if (a.basis === "general") card.append(el("p", "sv-careful", "This is not in your course material and I could not verify it. Check your textbook or lecturer before you rely on it."));
    if (a.basis === "uncertain") card.append(el("p", "sv-careful", "I could not establish a reliable answer. Do not guess from this. Look it up in your material."));
    cards.append(card);
    chip.addEventListener("click", function () { card.open = true; card.scrollIntoView({ behavior: "smooth", block: "start" }); });
  });
  glance.hidden = false;
  glance.scrollIntoView({ behavior: "smooth", block: "start" });
}
