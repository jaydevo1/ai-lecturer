/* =========================================================
   TMA HELPER PAGE (solve.js)
   A screenshot (shared from the phone, or chosen here) or typed text + one of your courses
   -> POST /api/solve -> answer, reason and where it is in your course material.
   common.js provides: apiFetch, postJson, startWaitTimer, getMyDocIds
   ========================================================= */
const $ = function (id) { return document.getElementById(id); };
function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; }

let shotData = null;          // { mimeType, data(base64) }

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
(async function () {
  const docs = await loadCourses();
  const sel = $("course");
  if (!docs.length) { sel.hidden = true; $("uploadLink").hidden = false; $("courseNote").textContent = "No course yet."; return; }
  let last = ""; try { last = localStorage.getItem("lastDocId") || ""; } catch (e) { /* fine */ }
  docs.forEach(function (d) {
    const o = el("option", "", d.courseTitle || d.name); o.value = d.docId;
    if (d.docId === last) o.selected = true;
    sel.append(o);
  });
})();

/* ---------- the screenshot ---------- */
function showShot(dataUrl) {
  $("shotImg").src = dataUrl;
  $("shotBox").hidden = false;
  $("pickBtn").hidden = true;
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
      shotData = { mimeType: "image/jpeg", data: dataUrl.split(",")[1] };
      showShot(dataUrl);
      resolve();
    };
    img.onerror = function () { URL.revokeObjectURL(url); reject(new Error("Could not open that picture.")); };
    img.src = url;
  });
}
$("file").addEventListener("change", function () {
  const f = $("file").files[0]; $("file").value = "";
  if (f) prepare(f).catch(function (e) { $("status").textContent = e.message; });
});
$("shotClear").addEventListener("click", function () { shotData = null; $("shotBox").hidden = true; $("pickBtn").hidden = false; });

// a screenshot shared from the phone's Share menu (caught by sw.js)
(async function () {
  if (!/[?&]shared=1/.test(location.search) || !("caches" in window)) return;
  try {
    const cache = await caches.open("noveda-shared-shot");
    const res = await cache.match("shot");
    if (res) { await prepare(await res.blob()); await cache.delete("shot"); $("status").textContent = "Screenshot received. Choose your course and tap Get the answer."; }
  } catch (e) { console.error(e); }
})();

/* ---------- ask ---------- */
$("solveBtn").addEventListener("click", async function () {
  const docId = $("course").value;
  const text = $("typed").value.trim();
  if (!docId) { $("status").textContent = "Choose a course first."; return; }
  if (!shotData && text.length < 3) { $("status").textContent = "Add a screenshot or type the question."; return; }
  $("solveBtn").disabled = true; $("results").textContent = "";
  try { localStorage.setItem("lastDocId", docId); } catch (e) { /* fine */ }
  const stop = startWaitTimer(function (m) { $("status").textContent = m; }, "Finding the answer in your material");
  try {
    const data = await postJson("/api/solve", shotData ? { docId: docId, image: shotData, text: text } : { docId: docId, text: text });
    $("status").textContent = "";
    render(data.answers || []);
  } catch (error) {
    console.error(error);
    $("status").textContent = error.message;
  } finally { stop(); $("solveBtn").disabled = false; }
});

function render(answers) {
  const box = $("results");
  box.textContent = "";
  if (!answers.length) { $("status").textContent = "No answer came back. Try again."; return; }
  answers.forEach(function (a, i) {
    const card = el("div", "sv-ans");
    card.append(el("p", "sv-q", (answers.length > 1 ? (i + 1) + ". " : "") + a.question));
    if (a.options && a.options.length) {
      const opts = el("div", "sv-opts");
      a.options.forEach(function (o, k) {
        const row = el("div", "sv-opt" + (k === a.optionIndex ? " is-right" : ""));
        row.append(el("b", "", "ABCDEF"[k] + "."), el("span", "", o));
        opts.append(row);
      });
      card.append(opts);
    } else {
      card.append(el("div", "sv-answer", a.answer));
    }
    if (a.reason) card.append(el("p", "sv-reason", a.reason));
    if (a.found && a.source) {
      const src = el("div", "sv-src");
      const where = [a.source.heading, a.source.page ? "around page " + a.source.page : ""].filter(Boolean).join(" · ");
      src.append(el("small", "", "Where in your material" + (where ? ": " + where : "")), el("span", "", "“" + a.source.quote + "”"));
      card.append(src);
    } else {
      card.append(el("p", "sv-warn", "Not found in your course material. This answer is general knowledge, so check it yourself."));
    }
    box.append(card);
  });
  box.scrollIntoView({ behavior: "smooth", block: "start" });
}
