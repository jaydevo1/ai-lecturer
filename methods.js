/* =========================================================
   METHOD CARDS  (methods.js)
   Opens from the course contents page ("Method cards" on a unit, for calculation courses).
   Asks the server (POST /api/methods) for the solving methods in that unit and draws one card per method:
   use it when / formula / steps / a worked example.
   ========================================================= */
const $ = function (id) { return document.getElementById(id); };
function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; }

let setup = null;
try { setup = JSON.parse(sessionStorage.getItem("methodCards") || "null"); } catch (error) { /* fine */ }
let round = 0, methods = [];

// $...$ becomes a real equation once KaTeX has loaded; until then (or if it never loads) the plain text stays
function renderMath(element, attempt) {
  attempt = attempt || 0;
  if (typeof window.renderMathInElement === "function") {
    try { window.renderMathInElement(element, { delimiters: [{ left: "$$", right: "$$", display: true }, { left: "$", right: "$", display: false }], throwOnError: false }); } catch (error) { /* plain text stays */ }
    return;
  }
  if (attempt < 20) setTimeout(function () { renderMath(element, attempt + 1); }, 250);
}

function section(label, child) {
  const wrap = el("div"); wrap.append(el("span", "mc-label", label), child); return wrap;
}

function drawCard(m, number) {
  const card = el("article", "mc");
  const h = el("h2"); h.append(el("span", "mc-num", String(number)), el("span", "", m.name)); card.append(h);
  card.append(section("Use it when", el("div", "mc-when", m.whenToUse)));
  if (m.formula) card.append(section("Formula", el("div", "mc-formula", /\$/.test(m.formula) ? m.formula : "$" + m.formula + "$")));
  const ol = el("ol", "mc-steps"); m.steps.forEach(function (s) { ol.append(el("li", "", s)); });
  card.append(section("Steps", ol));
  if (m.example) {
    const d = el("details"); d.append(el("summary", "", "Worked example"));
    d.append(el("p", "mc-q", m.example.question));
    const work = el("div", "mc-work"); m.example.working.forEach(function (l) { work.append(el("div", "", l)); }); d.append(work);
    if (m.example.resultText) d.append(el("div", "mc-ans", "Answer: " + m.example.resultText));
    card.append(d);
  }
  return card;
}

function drawAll() {
  const list = $("list"); list.textContent = "";
  methods.forEach(function (m, i) { list.append(drawCard(m, i + 1)); });
  renderMath(list);
}

async function fetchMethods() {
  const data = await postJson("/api/methods", { docId: setup.docId, title: setup.title, sections: setup.topics, round: round });
  return data.methods || [];
}

async function init() {
  if (!setup || !setup.docId || !setup.topics || !setup.topics.length) {
    $("loadingMsg").textContent = "Open a unit from the contents page and tap Method cards.";
    $("mTitle").textContent = "Method cards";
    return;
  }
  $("mTitle").textContent = setup.title;
  const stop = startWaitTimer(function (m) { $("loadingMsg").textContent = m; }, "Finding the methods in \"" + setup.title + "\"");
  try { methods = await fetchMethods(); stop(); }
  catch (error) {
    stop();
    $("loadingMsg").textContent = error.message || "Could not make the cards.";
    return;
  }
  if (!methods.length) { $("loadingMsg").textContent = "This unit has no solving methods to turn into cards. Try a unit with worked examples or calculations."; return; }
  if (window.trackEvent) window.trackEvent("methods_ready");
  $("loadingCard").hidden = true; $("list").hidden = false; $("moreBtn").hidden = false;
  drawAll();
  $("mNote").textContent = "Worked examples are checked with arithmetic. Formulas drawn as pictures in your PDF are filled in from general knowledge, so compare with your course.";
}

$("moreBtn").addEventListener("click", async function () {
  const b = $("moreBtn"); b.disabled = true; b.textContent = "Looking...";
  round++;
  try {
    const more = await fetchMethods();
    const have = new Set(methods.map(function (m) { return m.name.toLowerCase(); }));
    const fresh = more.filter(function (m) { return !have.has(m.name.toLowerCase()); });
    if (!fresh.length) $("mNote").textContent = "No new methods found in the next part of this unit.";
    else { methods = methods.concat(fresh); drawAll(); }
  } catch (error) { $("mNote").textContent = error.message; }
  b.disabled = false; b.textContent = "More methods";
});

init();
