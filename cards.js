/* =========================================================
   EXAM CARDS  (cards.js)
   Fill-in-the-blank cards from a unit/topic. Two views:
   - Summary: the sentences with the answers highlighted
   - Practice: type the missing word, Check, green/red, missed cards come back at the end
   Marking (in the browser): capital letters forgiven (unless Strict mode), spelling strict,
   spaces at the ends ignored.
   common.js provides: postJson, startWaitTimer
   ========================================================= */

const $ = function (id) { return document.getElementById(id); };
let setup = null;
try { setup = JSON.parse(sessionStorage.getItem("examCards") || "null"); } catch (e) { setup = null; }

let cards = [];
let round = 0;
let queue = [];       // card indexes still to ask
let asked = {};       // index -> already counted
let score = 0, total = 0, missed = [];
let current = -1, checked = false, retryPhase = false;

function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e; }
function btn(label, cls, fn) { const b = el("button", cls, label); b.type = "button"; b.addEventListener("click", fn); return b; }

function normSpaces(t) { return String(t || "").replace(/\s+/g, " ").trim(); }

// Returns { ok: bool, caseNote: bool }
function markAnswer(typed, answer, strict) {
  const a = normSpaces(typed), b = normSpaces(answer);
  if (a === b) return { ok: true, caseNote: false };
  if (!strict && a.toLowerCase() === b.toLowerCase()) return { ok: true, caseNote: true };
  return { ok: false, caseNote: false };
}

function showView(name) {
  $("summaryView").hidden = name !== "summary";
  $("practiceView").hidden = name !== "practice";
  $("endView").hidden = name !== "end";
  $("tabSummary").classList.toggle("is-on", name === "summary");
  $("tabPractice").classList.toggle("is-on", name !== "summary");
}

function drawSummary() {
  const list = $("summaryList");
  list.textContent = "";
  cards.forEach(function (c) {
    const row = el("div", "ec-item");
    const at = c.blank.indexOf("_____");
    row.append(document.createTextNode(c.blank.slice(0, at)));
    row.append(el("mark", "", c.answer));
    row.append(document.createTextNode(c.blank.slice(at + 5)));
    if (c.topic) row.append(el("span", "ec-src", (setup && setup.title ? setup.title + " · " : "") + c.topic));
    list.append(row);
  });
}

/* ---------- practice ---------- */
function startPractice(indexes) {
  queue = indexes.slice();
  asked = {}; score = 0; total = indexes.length; missed = []; retryPhase = false;
  showView("practice");
  nextCard();
}

function nextCard() {
  if (queue.length === 0) return finish();
  current = queue.shift();
  checked = false;
  const c = cards[current];
  const at = c.blank.indexOf("_____");
  const s = $("pSentence");
  s.textContent = "";
  s.append(document.createTextNode(c.blank.slice(0, at)), el("strong", "", "_____"), document.createTextNode(c.blank.slice(at + 5)));
  const input = $("pInput");
  input.value = ""; input.className = "ec-input"; input.readOnly = false;
  $("pFeedback").hidden = true;
  const n = asked[current] ? Object.keys(asked).length : Math.min(total, Object.keys(asked).length + 1);
  $("pCount").textContent = "Card " + n + " of " + total + (asked[current] ? " · second try" : "");
  $("pFill").style.width = Math.round((Object.keys(asked).length / Math.max(1, total)) * 100) + "%";
  const actions = $("pActions");
  actions.textContent = "";
  actions.append(btn("Check", "btn", checkAnswer), btn("Skip", "btn secondary", function () { reveal(false, false); }));
  input.focus();
}

function checkAnswer() {
  if (checked) return;
  const typed = $("pInput").value;
  if (!normSpaces(typed)) return;
  const r = markAnswer(typed, cards[current].answer, $("strictBox").checked);
  reveal(r.ok, r.caseNote);
}

function reveal(ok, caseNote) {
  checked = true;
  const c = cards[current];
  const input = $("pInput");
  input.readOnly = true;
  input.classList.add(ok ? "is-correct" : "is-wrong");
  const fb = $("pFeedback");
  fb.hidden = false;
  fb.className = "bq-feedback " + (ok ? "is-correct" : "is-wrong");
  fb.textContent = "";
  if (ok) {
    fb.append(el("strong", "", "Correct. "));
    if (caseNote) fb.append(document.createTextNode("The course writes it as \"" + c.answer + "\"."));
  } else {
    fb.append(el("strong", "", "Not quite. "));
    fb.append(document.createTextNode("The course says: "));
    const at = c.blank.indexOf("_____");
    fb.append(document.createTextNode(c.blank.slice(0, at)), el("mark", "", c.answer), document.createTextNode(c.blank.slice(at + 5)));
  }
  if (!asked[current]) {
    asked[current] = true;
    if (ok) score++; else missed.push(current);
  }
  if (!ok && !retryPhase && queue.indexOf(current) < 0 && missed.indexOf(current) >= 0 && !c._back) {
    c._back = true; queue.push(current);          // missed cards come back later in this round
  }
  const actions = $("pActions");
  actions.textContent = "";
  actions.append(btn(queue.length ? "Next" : "See result", "btn", nextCard));
}

function finish() {
  cards.forEach(function (c) { delete c._back; });
  showView("end");
  $("endScore").textContent = "You got " + score + " of " + total + " first time";
  $("endMsg").textContent = missed.length ? "Missed cards came back once during the round. Practise them again to lock them in." : "Every card right first time. Well done.";
  const a = $("endActions");
  a.textContent = "";
  if (missed.length) a.append(btn("Practise missed cards", "btn", function () { startPractice(missed.slice()); }));
  a.append(btn("Practise all again", "btn secondary", function () { startPractice(cards.map(function (c, i) { return i; })); }));
  a.append(btn("Back to summary", "btn secondary", function () { showView("summary"); }));
}

/* ---------- loading ---------- */
async function fetchCards() {
  const avoid = cards.map(function (c) { return c.sentence; });
  const data = await postJson("/api/cards", { docId: setup.docId, title: setup.title, sections: setup.topics, round: round, avoid: avoid, count: 10 });
  return data.cards || [];
}

async function init() {
  if (!setup || !setup.docId || !setup.topics || !setup.topics.length) {
    $("loadingMsg").textContent = "Open a unit from the contents page and tap Exam cards.";
    $("cardsTitle").textContent = "Exam cards";
    return;
  }
  $("cardsTitle").textContent = setup.title;
  const stop = startWaitTimer(function (m) { $("loadingMsg").textContent = m; }, "Making exam cards for \"" + setup.title + "\"");
  try {
    cards = await fetchCards();
    stop();
  } catch (error) {
    stop();
    $("loadingMsg").textContent = error.message || "Could not make the cards.";
    $("loadingCard").append(btn("Try again", "btn", function () { location.reload(); }));
    return;
  }
  $("loadingCard").hidden = true;
  $("board").hidden = false;
  drawSummary();
  showView("summary");
  $("cardsNote").textContent = "Cards use the course's own sentences. Always check important points against your course material.";
}

$("tabSummary").addEventListener("click", function () { showView("summary"); });
$("tabPractice").addEventListener("click", function () { if (cards.length) startPractice(cards.map(function (c, i) { return i; })); });
$("pInput").addEventListener("keydown", function (e) {
  if (e.key !== "Enter") return;
  if (!checked) checkAnswer(); else nextCard();
});
$("moreBtn").addEventListener("click", async function () {
  const b = $("moreBtn");
  b.disabled = true; b.textContent = "Making more...";
  round++;
  try {
    const more = await fetchCards();
    if (more.length === 0) throw new Error("No new cards could be made from this unit.");
    cards = cards.concat(more);
    drawSummary();
  } catch (error) { $("cardsNote").textContent = error.message; }
  b.disabled = false; b.textContent = "10 more cards";
});
$("dlBtn").addEventListener("click", function () { $("cardsNote").textContent = "The downloadable summary pack is coming soon as a Premium feature."; });

init();
