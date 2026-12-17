/* =========================================================
   EXAM PRACTICE / CBT  (exam.js)
   Looks and works like the real NOUN e-exam: timer, question grid, 5 questions a page,
   Previous / Next, Finish and submit -> review -> "are you sure?" -> score.
   Questions: half fill-in-the-blank (typed, from /api/cards) and half multiple choice (from /api/quiz),
   in the style of real past questions. The first questions open the exam at once; the rest load while you answer.
   Marking happens here in the browser.
   common.js provides: postJson, startWaitTimer
   ========================================================= */

const PER_PAGE = 5;
const MODES = {
  two:   { name: "E-exam (2-unit)", total: 70,  minutes: 60, mix: [45, 40, 15] },
  three: { name: "E-exam (3-unit)", total: 100, minutes: 90, mix: [45, 40, 15] },
  tma:   { name: "TMA practice",    total: 10,  minutes: 0,  mix: [100, 0, 0] },
  quick: { name: "Mock",            total: 20,  minutes: 20, mix: [45, 40, 15] }
};

const $ = function (id) { return document.getElementById(id); };
function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined && text !== null) e.textContent = text; return e; }

let setup = null;                                // {docId,title,topics,prefs} of the chosen course
let scoped = null;
try { scoped = JSON.parse(sessionStorage.getItem("bigQuiz") || "null"); } catch (e) { scoped = null; }
const wantScope = /[?&]scope=1/.test(location.search);

let mode = "two", unit = "two", pick = "e";
const S = { fill: [], mcq: [], tf: [] };            // loaded questions per kind
const T = { fill: 0, mcq: 0, tf: 0 };               // how many we plan per kind
const D = { fill: false, mcq: false, tf: false };   // that stream has stopped
let slots = [];                                     // shuffled order of kinds
let examRunKey = "";                                 // one id per exam practice, so the server counts it as ONE try
let runId = 0, pageNo = 0, secondsLeft = 0, timerId = null, started = 0, finished = false;

/* ---------- marking (same rules as the Exam Cards) ---------- */
function normSpaces(t) { return String(t || "").replace(/\s+/g, " ").trim(); }
function dropArticle(t) { return t.replace(/^(the|a|an)\s+/i, ""); }
function distance(a, b) {
  const m = a.length, n = b.length;
  if (Math.abs(m - n) > 1) return 2;
  const d = [];
  for (let i = 0; i <= m; i++) { d[i] = [i]; }
  for (let j = 1; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++)
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[m][n];
}
function fillCorrect(typed, answer) {
  const a = dropArticle(normSpaces(typed)).toLowerCase(), b = dropArticle(normSpaces(answer)).toLowerCase();
  if (!a) return false;
  if (a === b) return true;
  if (/[\d=+\/^²³]/.test(b)) {
    const sq = function (t) { return t.replace(/²/g, "2").replace(/³/g, "3").replace(/[\s*×·^]/g, ""); };
    return sq(a) === sq(b);
  }
  return b.length >= 6 && distance(a, b) <= 1;           // one slip of the keyboard is forgiven on longer words
}

/* ---------- the list of questions ---------- */
function shuffle(a) { for (let i = a.length - 1; i > 0; i--) { const k = Math.floor(Math.random() * (i + 1)); const t = a[i]; a[i] = a[k]; a[k] = t; } return a; }
// slots of a stream that stopped short are dropped, so the exam never has holes
function effSlots() {
  const seen = { fill: 0, mcq: 0, tf: 0 };
  return slots.filter(function (k) { seen[k]++; return !D[k] || seen[k] <= S[k].length; });
}
let eff = [];
function recalc() { eff = effSlots(); }
function totalCount() { return eff.length; }
function questionAt(i) {
  const k = eff[i]; if (!k) return null;
  let idx = 0; for (let n = 0; n < i; n++) if (eff[n] === k) idx++;
  return S[k][idx] || null;
}
function isAnswered(q) { return !!q && (q.kind === "fill" ? normSpaces(q.typed) !== "" : q.chosen !== undefined); }
function answeredCount() { let n = 0; for (let i = 0; i < totalCount(); i++) if (isAnswered(questionAt(i))) n++; return n; }
function pageCount() { return Math.max(1, Math.ceil(totalCount() / PER_PAGE)); }

/* ---------- setup screen ---------- */
function show(view) {
  ["setupView", "examView", "reviewView", "resultView"].forEach(function (id) { $(id).hidden = id !== view; });
  document.body.classList.toggle("in-exam", view === "examView" || view === "reviewView");
  window.scrollTo(0, 0);
}

function leafRefs(node) {
  if (!node.children || !node.children.length) {
    const refs = [];
    for (let part = 0; part < (node.parts || 1); part++) refs.push({ sectionId: node.id, part: part, title: node.title });
    return refs;
  }
  let all = [];
  node.children.forEach(function (c) { all = all.concat(leafRefs(c)); });
  return all;
}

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

function selectCourse(card, doc) {
  document.querySelectorAll(".ex-course-card").forEach(function (x) { x.classList.remove("is-on"); });
  card.classList.add("is-on");
  $("modeStep").hidden = false;
  $("startBtn").disabled = true;
  $("setupNote").textContent = "Getting your course ready...";
  const id = doc.docId;
  const finish = function (title, topics) {
    if (!topics.length) { $("setupNote").textContent = "This course has no topics yet."; return; }
    const prefs = (scoped && scoped.docId === id && scoped.prefs) || {};
    setup = { docId: id, title: title, topics: topics, prefs: prefs };
    $("setupNote").textContent = "";
    $("startBtn").disabled = false;
    try { localStorage.setItem("lastDocId", id); } catch (e) { /* fine */ }
  };
  if (wantScope && scoped && scoped.docId === id && scoped.topics && scoped.topics.length) { finish(scoped.title, scoped.topics); return; }
  apiFetch("/api/doc/" + encodeURIComponent(id)).then(function (r) { return r.json(); }).then(function (d) {
    let topics = [];
    (d.outline || []).forEach(function (n) { topics = topics.concat(leafRefs(n)); });
    finish(d.courseTitle || d.name || doc.courseTitle || doc.name, topics);
  }).catch(function () { $("setupNote").textContent = "Could not open this course. Try again."; });
}

function addCourseCard(doc, name) {
  const c = el("button", "ex-course-card");
  c.type = "button";
  c.append(el("strong", "", name), el("span", "", doc.pages ? doc.pages + " page" + (doc.pages === 1 ? "" : "s") : "Ready"));
  c.addEventListener("click", function () { selectCourse(c, doc); });
  $("courseList").append(c);
  return c;
}

async function initSetup() {
  let docs = await loadCourses();
  if (wantScope && scoped && scoped.docId) {
    const own = docs.find(function (d) { return d.docId === scoped.docId; });
    docs = [own || { docId: scoped.docId, courseTitle: scoped.title, name: scoped.title }];
  }
  $("uploadMore").hidden = false;
  if (!docs.length) { $("noCourse").hidden = false; $("uploadMore").hidden = true; return; }
  docs.forEach(function (doc) {
    addCourseCard(doc, (wantScope && scoped && scoped.docId === doc.docId) ? scoped.title : (doc.courseTitle || doc.name));
  });
  const list = $("courseList");
  let last = ""; try { last = localStorage.getItem("lastDocId") || ""; } catch (e) { /* fine */ }
  const first = docs.length === 1 ? 0 : Math.max(0, docs.findIndex(function (d) { return d.docId === last; }));
  if (docs.length === 1 || (wantScope && scoped)) list.children[first].click();
}

/* ---------- upload here: the course shows grey while it is prepared in the background ---------- */
const MAX_BYTES = 14 * 1024 * 1024, MAX_IMAGES = 6;
function readB64(file) {
  return new Promise(function (resolve, reject) {
    const r = new FileReader();
    r.onload = function () { resolve(String(r.result).split(",")[1] || ""); };
    r.onerror = function () { reject(new Error("Could not read " + file.name)); };
    r.readAsDataURL(file);
  });
}
async function uploadHere(files) {
  const note = $("uploadNote");
  const isPdf = function (f) { return f.type === "application/pdf" || /\.pdf$/i.test(f.name); };
  const isImg = function (f) { return /^image\/(png|jpeg|webp)$/.test(f.type); };
  if (files.reduce(function (s, f) { return s + f.size; }, 0) > MAX_BYTES) { note.textContent = "These files are too big (limit about 14 MB in total)."; return; }
  if (!((files.length === 1 && isPdf(files[0])) || (files.every(isImg) && files.length <= MAX_IMAGES))) {
    note.textContent = "Choose ONE PDF, or up to " + MAX_IMAGES + " photos (PNG, JPG, WEBP). Do not mix them."; return;
  }
  note.textContent = "";
  $("noCourse").hidden = true; $("uploadMore").hidden = false;
  const label = files[0].name.replace(/\.[^.]+$/, "");
  const card = el("button", "ex-course-card is-wait");
  card.type = "button"; card.disabled = true;
  card.append(el("strong", "", label), el("span", "", "Preparing your course in the background... you can wait here"));
  $("courseList").append(card);
  try {
    const payload = [];
    for (const f of files) payload.push({ name: f.name, mimeType: isPdf(f) ? "application/pdf" : f.type, data: await readB64(f) });
    const result = await postJson("/api/upload", { files: payload });
    try { rememberDoc(result.docId); } catch (e) { /* fine */ }
    if (window.trackEvent) window.trackEvent("upload");
    const doc = { docId: result.docId, courseTitle: result.courseTitle || label, name: label };
    card.classList.remove("is-wait"); card.disabled = false;
    card.replaceChildren(el("strong", "", doc.courseTitle), el("span", "", "Ready. Tap to choose it"));
    card.addEventListener("click", function () { selectCourse(card, doc); });
  } catch (error) {
    console.error(error);
    card.remove();
    note.textContent = "Could not prepare that file: " + error.message;
    if (!$("courseList").children.length) $("noCourse").hidden = false;
  }
}
document.querySelectorAll(".ex-file").forEach(function (inp) {
  inp.addEventListener("change", function () {
    const files = Array.from(inp.files); inp.value = "";
    if (files.length) uploadHere(files);
  });
});

function refreshModeCards() {
  document.querySelectorAll(".ex-mode").forEach(function (m) { m.classList.toggle("is-on", m.dataset.mode === pick); });
  $("eText").textContent = unit === "two" ? "70 questions, 1 hour (2-unit course)" : "100 questions, 1 hour 30 minutes (3-unit course)";
  mode = pick === "e" ? unit : pick;
}
document.querySelectorAll(".ex-mode-main").forEach(function (b) {
  b.addEventListener("click", function () { pick = b.parentElement.dataset.mode; refreshModeCards(); });
});
document.querySelectorAll(".ex-units button").forEach(function (b) {
  b.addEventListener("click", function () {
    unit = b.dataset.unit; pick = "e";
    document.querySelectorAll(".ex-units button").forEach(function (x) { x.classList.toggle("is-on", x === b); });
    refreshModeCards();
  });
});
$("startBtn").addEventListener("click", startExam);
refreshModeCards();
initSetup();

/* ---------- getting the questions ---------- */
function slice(list, part, parts) {
  const from = Math.floor((part * list.length) / parts), to = Math.floor(((part + 1) * list.length) / parts);
  const out = list.slice(from, Math.max(to, from + 1));
  return out.length ? out : [list[part % list.length]];
}

function swapAnswer(sentence, answer, other) {
  const i = sentence.toLowerCase().indexOf(String(answer).toLowerCase());
  if (i < 0) return null;
  return sentence.slice(0, i) + other + sentence.slice(i + String(answer).length);
}

// Cards give fill-in questions AND true/false statements (a statement is the full sentence, true,
// or the same sentence with the answer swapped for another answer, false)
async function loadCards(run) {
  const target = T.fill + T.tf;
  let round = 0, empty = 0, got = 0, idx = 0;
  const seen = {}, answers = [];
  const maxRounds = Math.ceil(target / 6) + 6;
  while ((S.fill.length < T.fill || S.tf.length < T.tf) && round < maxRounds && run === runId) {
    try {
      const data = await postJson("/api/cards", {
        examRun: examRunKey, docId: setup.docId, title: setup.title, sections: setup.topics, round: round,
        avoid: S.fill.slice(-30).map(function (c) { return c.sentence || c.text; }), count: 10
      });
      if (run !== runId) return;
      let added = 0;
      (data.cards || []).forEach(function (c) {
        const key = String(c.answer).toLowerCase();
        if (seen[key]) return;
        seen[key] = true;
        const wantTf = S.tf.length < T.tf && (idx % 4 === 3 || S.fill.length >= T.fill);
        const wantFill = S.fill.length < T.fill;
        idx++;
        if (wantTf) {
          const others = answers.filter(function (a) { return a.toLowerCase() !== key; });
          const falsy = S.tf.length % 2 === 1 && others.length;
          const swapped = falsy ? swapAnswer(c.sentence, c.answer, others[Math.floor(Math.random() * others.length)]) : null;
          S.tf.push({ kind: "tf", text: "True or false: " + (swapped || c.sentence), options: ["True", "False"], correct: swapped ? 1 : 0,
            explanation: swapped ? "Correct statement: " + c.sentence : "", topic: c.topic || "General" });
          added++;
        } else if (wantFill) {
          S.fill.push({ kind: "fill", text: c.blank.replace("_____", "__________"), answer: c.answer, sentence: c.sentence, topic: c.topic || "General", typed: "" });
          added++;
        }
        answers.push(String(c.answer));
      });
      empty = added ? 0 : empty + 1;
    } catch (error) { console.error(error); empty++; }
    round++;
    if (empty >= 3) break;
    recalc(); refresh();
  }
  D.fill = true; D.tf = true;
  recalc();
  if (run === runId) refresh();
}

async function loadMcq(run) {
  const batches = Math.ceil(T.mcq / 10);
  let failed = 0;
  for (let b = 0; b < batches && run === runId; b++) {
    const want = Math.min(10, T.mcq - S.mcq.length);
    if (want <= 0) break;
    try {
      const prefs = setup.prefs || {};
      const data = await postJson("/api/quiz", {
        examRun: examRunKey, lessonTitle: setup.title, docId: setup.docId,
        sections: slice(setup.topics, b, batches).map(function (r) { return { sectionId: r.sectionId, part: r.part }; }),
        count: want, round: Math.floor(b / Math.max(1, setup.topics.length)),
        avoid: S.mcq.slice(-50).map(function (q) { return q.text; }),
        level: prefs.level, difficulty: prefs.difficulty, approach: "exam", wholeUnit: false
      });
      if (run !== runId) return;
      data.questions.slice(0, want).forEach(function (q) {
        S.mcq.push({ kind: "mcq", text: q.question, options: q.options, correct: q.correctIndex, explanation: q.explanation || "", topic: q.topic || "General" });
      });
      failed = 0;
    } catch (error) {
      console.error(error);
      if (++failed >= 2) break;
      b--;
    }
    recalc(); refresh();
  }
  D.mcq = true;
  recalc();
  if (run === runId) refresh();
}

/* ---------- start ---------- */
async function startExam() {
  if (!setup) return;
  runId++;
  examRunKey = Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
  const run = runId;
  const m = MODES[mode];
  const mix = m.mix;
  T.fill = Math.round(m.total * mix[0] / 100); T.mcq = Math.round(m.total * mix[1] / 100); T.tf = m.total - T.fill - T.mcq;
  S.fill = []; S.mcq = []; S.tf = [];
  D.fill = D.mcq = D.tf = false;
  if (!T.mcq) D.mcq = true;
  if (!T.tf && !T.mcq) D.tf = true;
  slots = shuffle([].concat(Array(T.fill).fill("fill"), Array(T.mcq).fill("mcq"), Array(T.tf).fill("tf")));
  pageNo = 0; finished = false; recalc();
  $("startBtn").disabled = true;
  const stop = startWaitTimer(function (msg) { $("setupNote").textContent = msg; }, "Preparing your exam");
  loadCards(run); if (T.mcq) loadMcq(run);
  // open as soon as the first page of questions is ready
  const t0 = Date.now();
  const firstReady = function () { for (let i = 0; i < Math.min(PER_PAGE, totalCount()); i++) if (!questionAt(i)) return false; return totalCount() > 0; };
  while (run === runId && !firstReady() && !(D.fill && D.mcq && D.tf) && Date.now() - t0 < 150000) {
    await new Promise(function (r) { setTimeout(r, 400); });
  }
  stop();
  $("startBtn").disabled = false;
  if (run !== runId) return;
  recalc();
  if (!totalCount()) {
    $("setupNote").textContent = "Could not prepare the exam. Wait a moment and try again.";
    return;
  }
  $("setupNote").textContent = "";
  $("courseName").textContent = setup.title;
  $("leftNote").textContent = m.name + ". Answer in the boxes or pick an option. Tap a number in the grid to jump to a question.";
  started = Date.now();
  secondsLeft = m.minutes * 60;
  $("timerBox").hidden = !m.minutes; document.querySelector(".ex-timer.big").hidden = !m.minutes;
  show("examView");
  draw();
  clearInterval(timerId);
  if (m.minutes) timerId = setInterval(tick, 1000);
  tick();
}

function tick() {
  if (finished) return;
  const m = MODES[mode];
  if (!m.minutes) return;
  const elapsed = Math.floor((Date.now() - started) / 1000);
  secondsLeft = Math.max(0, m.minutes * 60 - elapsed);
  const text = String(Math.floor(secondsLeft / 60)).padStart(2, "0") + ":" + String(secondsLeft % 60).padStart(2, "0");
  $("timer").textContent = text; $("timerBig").textContent = text;
  document.querySelectorAll(".ex-timer").forEach(function (t) { t.classList.toggle("low", secondsLeft <= 300); });
  if (secondsLeft <= 0) submit(true);
}

/* ---------- drawing ---------- */
function refresh() { if (!$("examView").hidden && !finished) { drawGrid(); drawPager(); updateProgress(); fillPending(); } }

function updateProgress() { $("progressText").textContent = answeredCount() + "/" + totalCount(); }

function draw() { drawQuestions(); drawGrid(); drawPager(); updateProgress(); }

function drawQuestions() {
  const list = $("questionList");
  list.textContent = "";
  const from = pageNo * PER_PAGE, to = Math.min(totalCount(), from + PER_PAGE);
  for (let i = from; i < to; i++) {
    const q = questionAt(i);
    const box = el("section", "ex-q"); box.id = "q" + i; box.dataset.index = i;
    box.append(el("div", "ex-qnum", "Question " + (i + 1)));
    if (!q) { box.append(el("p", "ex-wait", "Preparing this question...")); list.append(box); continue; }
    box.append(el("p", "ex-qtext", q.text));
    if (q.kind === "fill") {
      const input = el("input", "ex-input");
      input.type = "text"; input.value = q.typed || ""; input.placeholder = "Type your answer";
      input.autocomplete = "off"; input.autocapitalize = "none"; input.spellcheck = false;
      input.addEventListener("input", function () { q.typed = input.value; drawGrid(); updateProgress(); });
      box.append(input);
    } else {
      const opts = el("div", "ex-opts");
      q.options.forEach(function (text, k) {
        const b = el("button", "ex-opt" + (q.chosen === k ? " is-on" : ""));
        b.type = "button";
        if (q.kind === "mcq") b.append(el("b", "", "ABCD"[k] + "."));
        b.append(el("span", "", text));
        b.addEventListener("click", function () {
          q.chosen = k;
          opts.querySelectorAll(".ex-opt").forEach(function (x, j) { x.classList.toggle("is-on", j === k); });
          drawGrid(); updateProgress();
        });
        opts.append(b);
      });
      box.append(opts);
    }
    list.append(box);
  }
}

// when a waiting question arrives while the page is open, fill it in
function fillPending() {
  let need = false;
  document.querySelectorAll("#questionList .ex-q").forEach(function (box) {
    const i = Number(box.dataset.index);
    if (questionAt(i) && box.querySelector(".ex-wait")) need = true;
    if (i >= totalCount()) need = true;
  });
  const wantCount = Math.min(PER_PAGE, Math.max(0, totalCount() - pageNo * PER_PAGE));
  if (need || document.querySelectorAll("#questionList .ex-q").length !== wantCount) {
    const active = document.activeElement && document.activeElement.classList.contains("ex-input");
    if (!active) drawQuestions();
  }
  if (pageNo >= pageCount()) { pageNo = pageCount() - 1; drawQuestions(); }
}

function cellClass(i) {
  const q = questionAt(i);
  const onPage = Math.floor(i / PER_PAGE) === pageNo;
  return "ex-cell" + (isAnswered(q) ? " answered" : "") + (onPage ? " now" : "") + (!q ? " pending" : "");
}

function drawGrid() {
  const grid = $("grid");
  grid.textContent = "";
  for (let i = 0; i < totalCount(); i++) {
    const c = el("button", cellClass(i), String(i + 1));
    c.type = "button";
    c.addEventListener("click", function () { goTo(i); $("gridPanel").classList.remove("is-open"); });
    grid.append(c);
  }
}

function drawPager() {
  const pager = $("pager");
  pager.textContent = "";
  const last = pageNo >= pageCount() - 1;
  const prev = el("button", "ex-btn", "Previous"); prev.type = "button";
  prev.addEventListener("click", function () { go(pageNo - 1); });
  if (pageNo > 0) pager.append(prev); else pager.append(el("span", "spacer"));
  const next = el("button", last ? "ex-btn ex-primary" : "ex-btn ex-primary", last ? "Finish and submit" : "Next"); next.type = "button";
  next.addEventListener("click", function () { if (last) openReview(); else go(pageNo + 1); });
  pager.append(next);
}

function go(p) { pageNo = Math.max(0, Math.min(p, pageCount() - 1)); drawQuestions(); drawGrid(); drawPager(); window.scrollTo(0, 0); }
function goTo(i) {
  pageNo = Math.floor(i / PER_PAGE);
  drawQuestions(); drawGrid(); drawPager();
  const box = $("q" + i);
  if (box) box.scrollIntoView({ block: "start" }); else window.scrollTo(0, 0);
}

$("gridOpen").addEventListener("click", function () { $("gridPanel").classList.add("is-open"); });
$("gridClose").addEventListener("click", function () { $("gridPanel").classList.remove("is-open"); });
$("finishLink").addEventListener("click", function () { $("gridPanel").classList.remove("is-open"); openReview(); });

/* ---------- review, confirm, result ---------- */
function openReview() {
  const total = totalCount(), done = answeredCount();
  $("reviewInfo").textContent = "You answered " + done + " of " + total + " questions. " + (total - done ? (total - done) + " not answered (grey)." : "Every question is answered.") + " Tap a number to go back to it.";
  const grid = $("reviewGrid");
  grid.textContent = "";
  for (let i = 0; i < total; i++) {
    const c = el("button", "ex-cell" + (isAnswered(questionAt(i)) ? " answered" : ""), String(i + 1));
    c.type = "button";
    c.addEventListener("click", function () { show("examView"); goTo(i); });
    grid.append(c);
  }
  show("reviewView");
}
$("backToExam").addEventListener("click", function () { show("examView"); });
$("submitBtn").addEventListener("click", function () {
  const total = totalCount(), left = total - answeredCount();
  $("confirmText").textContent = left ? "You still have " + left + " question" + (left === 1 ? "" : "s") + " not answered. Once you submit you cannot change your answers." : "Once you submit you cannot change your answers.";
  $("confirm").hidden = false;
});
$("confirmNo").addEventListener("click", function () { $("confirm").hidden = true; });
$("confirmYes").addEventListener("click", function () { $("confirm").hidden = true; submit(false); });

function submit(timeUp) {
  if (finished) return;
  finished = true;
  runId++;                                      // stop loading
  clearInterval(timerId);
  $("confirm").hidden = true;
  const total = totalCount();
  let right = 0;
  const perTopic = {}, missed = [];
  for (let i = 0; i < total; i++) {
    const q = questionAt(i);
    if (!q) continue;
    const ok = q.kind === "fill" ? fillCorrect(q.typed, q.answer) : q.chosen === q.correct;
    const t = q.topic || "General";
    perTopic[t] = perTopic[t] || { right: 0, total: 0 };
    perTopic[t].total++;
    if (ok) { right++; perTopic[t].right++; } else missed.push({ n: i + 1, q: q });
  }
  const pct = total ? Math.round((right / total) * 100) : 0;
  const used = Math.round((Date.now() - started) / 60000);
  $("scoreBig").textContent = right + " / " + total + "  (" + pct + "%)";
  $("scoreMsg").textContent = (timeUp ? "Time was up. " : "") + (pct >= 70 ? "Excellent. You are exam ready on this part." : pct >= 50 ? "Good, but there is room to improve. Look at what you missed below." : "Keep going. Go back through the lessons and cards for the topics below, then try again.") + " Time used: " + used + " min.";
  const rows = $("topicRows");
  rows.textContent = "";
  Object.keys(perTopic).sort(function (a, b) { return perTopic[a].right / perTopic[a].total - perTopic[b].right / perTopic[b].total; }).forEach(function (name) {
    const t = perTopic[name], p = Math.round((t.right / t.total) * 100);
    const row = el("div", "ex-row" + (p < 50 ? " weak" : ""));
    row.append(el("span", "name", name), el("span", "pct", t.right + "/" + t.total + " (" + p + "%)"));
    rows.append(row);
  });
  const list = $("missedList");
  list.textContent = "";
  $("missedHead").hidden = !missed.length;
  missed.forEach(function (m) {
    const box = el("div", "ex-miss");
    box.append(el("div", "", m.n + ". " + m.q.text));
    const yours = m.q.kind === "fill" ? (normSpaces(m.q.typed) || "(no answer)") : (m.q.chosen === undefined ? "(no answer)" : m.q.options[m.q.chosen]);
    box.append(el("div", "yours", "Your answer: " + yours));
    box.append(el("div", "right", "Correct answer: " + (m.q.kind === "fill" ? m.q.answer : m.q.options[m.q.correct])));
    if (m.q.explanation) box.append(el("div", "", m.q.explanation));
    list.append(box);
  });
  show("resultView");
}

function leaveExam() { runId++; finished = true; clearInterval(timerId); $("exitModal").hidden = true; $("confirm").hidden = true; $("startBtn").disabled = !setup; show("setupView"); }
["exitBtn", "exitBtn2"].forEach(function (id) { $(id).addEventListener("click", function () { $("exitModal").hidden = false; }); });
$("exitNo").addEventListener("click", function () { $("exitModal").hidden = true; });
$("exitYes").addEventListener("click", leaveExam);
$("againBtn").addEventListener("click", leaveExam);
