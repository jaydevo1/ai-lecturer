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
  two:   { name: "2-unit course", total: 70,  minutes: 60, text: "70 questions, 1 hour (like most 2-unit exams)" },
  three: { name: "3-unit course", total: 100, minutes: 90, text: "100 questions, 1 hour 30 minutes" },
  tma:   { name: "TMA practice",  total: 10,  minutes: 0,  text: "10 questions, no timer" },
  quick: { name: "Quick mock",    total: 20,  minutes: 20, text: "20 questions, 20 minutes" }
};

const $ = function (id) { return document.getElementById(id); };
function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined && text !== null) e.textContent = text; return e; }

let setup = null;
try { setup = JSON.parse(sessionStorage.getItem("bigQuiz") || "null"); } catch (e) { setup = null; }

let mode = "two";
let fillQs = [], mcqQs = [];                    // loaded questions, in order
let fillTarget = 0, mcqTarget = 0;              // how many we plan
let fillDone = false, mcqDone = false;          // that stream has stopped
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
function fillLen() { return fillDone ? fillQs.length : fillTarget; }
function mcqLen() { return mcqDone ? mcqQs.length : mcqTarget; }
function totalCount() { return fillLen() + mcqLen(); }
function questionAt(i) { const f = fillLen(); return i < f ? fillQs[i] || null : mcqQs[i - f] || null; }
function isAnswered(q) { return !!q && (q.kind === "fill" ? normSpaces(q.typed) !== "" : q.chosen !== undefined); }
function answeredCount() { let n = 0; for (let i = 0; i < totalCount(); i++) if (isAnswered(questionAt(i))) n++; return n; }
function pageCount() { return Math.max(1, Math.ceil(totalCount() / PER_PAGE)); }

/* ---------- setup screen ---------- */
function show(view) {
  ["setupView", "examView", "reviewView", "resultView"].forEach(function (id) { $(id).hidden = id !== view; });
  window.scrollTo(0, 0);
}

if (!setup || !setup.docId || !setup.topics || !setup.topics.length) {
  $("examTitle").textContent = "No course chosen";
  $("setupInfo").textContent = "Go to the contents and tap Quiz on a module, a unit or the whole course, then choose Exam practice.";
  $("startBtn").hidden = true;
} else {
  $("examTitle").textContent = "Exam practice: " + setup.title;
  $("backLink").href = "outline.html?doc=" + encodeURIComponent(setup.docId);
  $("homeLink").href = "outline.html?doc=" + encodeURIComponent(setup.docId);
  Object.keys(MODES).forEach(function (key) {
    const b = el("button", "ex-mode" + (key === mode ? " is-on" : ""));
    b.type = "button";
    b.append(el("strong", "", MODES[key].name), el("span", "", MODES[key].text));
    b.addEventListener("click", function () {
      mode = key;
      document.querySelectorAll(".ex-mode").forEach(function (x) { x.classList.remove("is-on"); });
      b.classList.add("is-on");
    });
    $("modes").append(b);
  });
  $("startBtn").addEventListener("click", startExam);
}

/* ---------- getting the questions ---------- */
function slice(list, part, parts) {
  const from = Math.floor((part * list.length) / parts), to = Math.floor(((part + 1) * list.length) / parts);
  const out = list.slice(from, Math.max(to, from + 1));
  return out.length ? out : [list[part % list.length]];
}

async function loadFill(run) {
  let round = 0, empty = 0;
  const seen = {};
  const maxRounds = Math.ceil(fillTarget / 6) + 6;
  while (fillQs.length < fillTarget && round < maxRounds && run === runId) {
    try {
      const data = await postJson("/api/cards", {
        docId: setup.docId, title: setup.title, sections: setup.topics, round: round,
        avoid: fillQs.slice(-40).map(function (c) { return c.sentence; }), count: 10
      });
      if (run !== runId) return;
      let added = 0;
      (data.cards || []).forEach(function (c) {
        const key = String(c.answer).toLowerCase();
        if (fillQs.length >= fillTarget || seen[key]) return;
        seen[key] = true;
        fillQs.push({ kind: "fill", text: c.blank.replace("_____", "__________"), answer: c.answer, topic: c.topic || "General", typed: "" });
        added++;
      });
      empty = added ? 0 : empty + 1;
    } catch (error) {
      console.error(error);
      empty++;
    }
    round++;
    if (empty >= 3) break;
    refresh();
  }
  fillDone = true;
  if (run === runId) refresh();
}

async function loadMcq(run) {
  const batches = Math.ceil(mcqTarget / 10);
  let failed = 0;
  for (let b = 0; b < batches && run === runId; b++) {
    const want = Math.min(10, mcqTarget - mcqQs.length);
    if (want <= 0) break;
    try {
      const prefs = setup.prefs || {};
      const data = await postJson("/api/quiz", {
        lessonTitle: setup.title, docId: setup.docId,
        sections: slice(setup.topics, b, batches).map(function (r) { return { sectionId: r.sectionId, part: r.part }; }),
        count: want, round: Math.floor(b / Math.max(1, setup.topics.length)),
        avoid: mcqQs.slice(-50).map(function (q) { return q.text; }),
        level: prefs.level, difficulty: prefs.difficulty, approach: "exam", wholeUnit: false
      });
      if (run !== runId) return;
      data.questions.slice(0, want).forEach(function (q) {
        mcqQs.push({ kind: "mcq", text: q.question, options: q.options, correct: q.correctIndex, explanation: q.explanation || "", topic: q.topic || "General" });
      });
      failed = 0;
    } catch (error) {
      console.error(error);
      if (++failed >= 2) break;
      b--;                                           // one retry of the same batch
    }
    refresh();
  }
  mcqDone = true;
  if (run === runId) refresh();
}

/* ---------- start ---------- */
async function startExam() {
  runId++;
  const run = runId;
  const m = MODES[mode];
  fillTarget = Math.ceil(m.total / 2); mcqTarget = m.total - fillTarget;
  fillQs = []; mcqQs = []; fillDone = false; mcqDone = false; pageNo = 0; finished = false;
  $("startBtn").disabled = true;
  const stop = startWaitTimer(function (msg) { $("setupNote").textContent = msg; }, "Preparing your exam");
  loadFill(run); loadMcq(run);
  // open as soon as the first few questions are ready
  const t0 = Date.now();
  while (run === runId && fillQs.length < Math.min(5, fillTarget) && mcqQs.length < Math.min(5, mcqTarget) && !(fillDone && mcqDone) && Date.now() - t0 < 150000) {
    await new Promise(function (r) { setTimeout(r, 400); });
  }
  stop();
  $("startBtn").disabled = false;
  if (run !== runId) return;
  if (!fillQs.length && !mcqQs.length) {
    $("setupNote").textContent = "Could not prepare the exam. Wait a moment and try again.";
    return;
  }
  $("setupNote").textContent = "";
  $("courseName").textContent = setup.title;
  $("leftNote").textContent = m.name + ". Answer in the boxes. Tap a number in the grid to jump to a question.";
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
        b.append(el("b", "", "ABCD"[k] + "."), el("span", "", text));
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

$("againBtn").addEventListener("click", function () { runId++; finished = false; clearInterval(timerId); show("setupView"); });
