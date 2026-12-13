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
let queue = [];
let asked = {};       // index -> already counted
let score = 0, total = 0, missed = [];
let page = [], retried = {}, checked = false;

function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e; }
function btn(label, cls, fn) { const b = el("button", cls, label); b.type = "button"; b.addEventListener("click", fn); return b; }

function normSpaces(t) { return String(t || "").replace(/\s+/g, " ").trim(); }

// Returns { ok: bool, caseNote: bool }
function dropArticle(t) { return t.replace(/^(the|a|an)\s+/i, ""); }   // "the" at the start is never the point
function markAnswer(typed, answer, strict) {
  const a = dropArticle(normSpaces(typed)), b = dropArticle(normSpaces(answer));
  if (a === b) return { ok: true, caseNote: false };
  if (!strict && a.toLowerCase() === b.toLowerCase()) return { ok: true, caseNote: true };
  // formulas and numbers: ignore spaces, multiplication signs and superscripts ("F = k q1 q2 / r^2")
  if (/[\d=+\/^\u00b2\u00b3]/.test(b)) {
    const sq = function (t) { return t.toLowerCase().replace(/\u00b2/g, "2").replace(/\u00b3/g, "3").replace(/[\s*\u00d7\u00b7^]/g, ""); };
    if (sq(a) === sq(b)) return { ok: true, caseNote: false };
  }
  return { ok: false, caseNote: false };
}

function showView(name) {
  $("summaryView").hidden = name !== "summary";
  $("practiceView").hidden = name !== "practice";
  $("endView").hidden = name !== "end";
  $("tabSummary").classList.toggle("is-on", name === "summary");
  $("tabPractice").classList.toggle("is-on", name !== "summary");
}

const BLANK = "__________";
function blankText(c) { return c.blank.replace("_____", BLANK); }

function drawSummary() {
  const list = $("summaryList");
  list.textContent = "";
  cards.forEach(function (c) {
    const row = el("div", "ec-item");
    row.append(el("div", "ec-q", blankText(c)));
    row.append(el("mark", "ec-a", c.answer));
    list.append(row);
  });
}

/* ---------- practice: 5 cards per page, with Back / Forward ---------- */
const PAGE = 5;
let history = [];      // finished pages: { idxs, typed, results }
let viewing = -1;      // -1 = the live page, otherwise a position in history
let liveTyped = [];    // what was typed on the live page if you went Back before checking

function startPractice(indexes) {
  queue = indexes.slice();
  asked = {}; score = 0; total = indexes.length; missed = []; retried = {};
  history = []; viewing = -1; liveTyped = [];
  showView("practice");
  nextPage();
}

function nextPage() {
  if (queue.length === 0) return finish();
  page = queue.splice(0, PAGE);
  checked = false; viewing = -1; liveTyped = [];
  drawPage(page, [], null);
}

function drawPage(idxs, typedArr, results) {
  const wrap = $("pItems");
  wrap.textContent = "";
  idxs.forEach(function (idx, n) {
    const item = el("div", "ec-card");
    item.append(el("p", "ec-sentence", (n + 1) + ". " + blankText(cards[idx])));
    const input = el("input", "ec-input");
    input.type = "text"; input.autocomplete = "off"; input.autocapitalize = "off"; input.spellcheck = false;
    input.placeholder = "Type the missing word";
    input.value = typedArr[n] || "";
    input.addEventListener("keydown", function (e) {
      if (e.key !== "Enter" || results) return;
      const all = Array.from(wrap.querySelectorAll("input"));
      const next = all[all.indexOf(input) + 1];
      if (next) next.focus(); else checkPage();
    });
    const fb = el("div", "bq-feedback ec-fb");
    fb.hidden = true;
    item.append(input, fb);
    wrap.append(item);
    if (results) showResult(input, fb, cards[idx], results[n]);
  });
  const done = Object.keys(asked).length;
  const live = viewing === -1;
  $("pCount").textContent = !live ? "Reviewing an earlier page" : done >= total ? "Missed cards, second try" : "Cards " + (done + 1) + " to " + Math.min(total, done + idxs.length) + " of " + total;
  $("pFill").style.width = Math.round((done / Math.max(1, total)) * 100) + "%";
  drawActions(results);
}

function drawActions(results) {
  const actions = $("pActions");
  actions.textContent = "";
  const live = viewing === -1;
  if (live && !checked) actions.append(btn("Check answers", "btn", checkPage));
  if (live && checked) actions.append(btn(queue.length ? "Next " + Math.min(PAGE, queue.length) : "See result", "btn", nextPage));
  if (!live) actions.append(btn("Forward", "btn", goForward));
  if ((live && olderCount() > 0) || viewing > 0) actions.append(btn("Back", "btn secondary", goBack));
  actions.append(btn("Exit to summary", "btn secondary", function () { showView("summary"); }));
}

function showResult(input, fb, c, r) {
  input.readOnly = true;
  input.classList.add(r.ok ? "is-correct" : "is-wrong");
  fb.hidden = false;
  fb.className = "bq-feedback ec-fb " + (r.ok ? "is-correct" : "is-wrong");
  fb.textContent = "";
  if (r.ok) {
    fb.append(el("strong", "", "Correct. "));
    if (r.caseNote) fb.append(document.createTextNode("The course writes it as \"" + c.answer + "\"."));
  } else {
    fb.append(el("strong", "", "Not quite. "), document.createTextNode("Answer: "), el("mark", "", c.answer));
  }
}

function olderCount() { return history.length - (checked ? 1 : 0); }   // pages before the live one

function goBack() {
  if (viewing === -1) {
    liveTyped = Array.from($("pItems").querySelectorAll("input")).map(function (i) { return i.value; });
    viewing = olderCount() - 1;
  } else if (viewing > 0) {
    viewing--;
  }
  const h = history[viewing];
  drawPage(h.idxs, h.typed, h.results);
}

function goForward() {
  if (viewing < olderCount() - 1) {
    viewing++;
    const h = history[viewing];
    drawPage(h.idxs, h.typed, h.results);
    return;
  }
  viewing = -1;
  if (checked) {
    const latest = history[history.length - 1];
    drawPage(page, latest.typed, latest.results);
  } else {
    drawPage(page, liveTyped, null);
  }
}

function checkPage() {
  if (checked || viewing !== -1) return;
  checked = true;
  const strict = $("strictBox").checked;
  const items = $("pItems").querySelectorAll(".ec-card");
  const typedArr = [], results = [];
  page.forEach(function (idx, n) {
    const c = cards[idx];
    const input = items[n].querySelector("input");
    const r = normSpaces(input.value) ? markAnswer(input.value, c.answer, strict) : { ok: false, caseNote: false };
    typedArr.push(input.value); results.push(r);
    showResult(input, items[n].querySelector(".ec-fb"), c, r);
    if (!asked[idx]) {
      asked[idx] = true;
      if (r.ok) score++; else missed.push(idx);
    }
    if (!r.ok && !retried[idx]) { retried[idx] = true; queue.push(idx); }   // missed cards come back once at the end
  });
  history.push({ idxs: page, typed: typedArr, results: results });
  drawActions(results);
}

function finish() {
  showView("end");
  $("endScore").textContent = "You got " + score + " of " + total + " first time";
  $("endMsg").textContent = missed.length ? "Missed cards came back once at the end. Practise them again to lock them in." : "Every card right first time. Well done.";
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
    $("loadingMsg").textContent = "Open a unit from the contents page and tap Summary cards.";
    $("cardsTitle").textContent = "Summary cards";
    return;
  }
  $("cardsTitle").textContent = setup.title;
  const stop = startWaitTimer(function (m) { $("loadingMsg").textContent = m; }, "Making summary cards for \"" + setup.title + "\"");
  try {
    cards = await fetchCards();
    stop();
  } catch (error) {
    stop();
    $("loadingMsg").textContent = error.message || "Could not make the cards.";
    $("loadingCard").append(btn("Try again", "btn", function () { location.reload(); }));
    return;
  }
  if (window.trackEvent) window.trackEvent("cards_ready");
  $("loadingCard").hidden = true;
  $("board").hidden = false;
  drawSummary();
  showView("summary");
  $("cardsNote").textContent = "Cards use the course's own sentences. Always check important points against your course material.";
}

$("tabSummary").addEventListener("click", function () { showView("summary"); });
$("tabPractice").addEventListener("click", function () { if (cards.length) startPractice(cards.map(function (c, i) { return i; })); });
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
