/* =========================================================
   RETRIEVAL for the TMA helper (server/retrieval.js)
   Finds the parts of the student's course material that match a question.
   - Words are reduced to their stems (languages = language, compiling = compil...), so different forms match.
   - Ranking is BM25: rare words (applet, subscript) count far more than common ones (program, computer).
   - Pairs of words count too, so the phrase "high level" beats the single words.
   - A multiple-choice question is searched several times: the question alone, and the question with EACH option.
     (the right option's name is often the heading of the passage that teaches it)
   - Real PDF page numbers come from doc.pageStarts; the printed page number is read from the page itself.
   - Nothing here calls the AI, so it is free and instant.
   ========================================================= */
"use strict";

const STOP = new Set(("a an the and or of to in on at for from by with as is are was were be been being it its this that these those which what when where who whom whose why how " +
  "not no yes do does did done have has had can could will would shall should may might must into out over under than then also following statement true false " +
  "option options answer question correct one two three four all any each other such some most more many much very only use used using called known refers refer example following").split(" "));

function stem(w) {
  w = w.toLowerCase();
  if (w.length <= 3) return w;
  w = w.replace(/'s$/, "");
  if (/ies$/.test(w) && w.length > 4) return w.slice(0, -3) + "y";
  if (/(sses|xes|ches|shes)$/.test(w)) return w.slice(0, -2);
  if (/ing$/.test(w) && w.length > 5) return w.slice(0, -3);
  if (/ed$/.test(w) && w.length > 4) return w.slice(0, -2);
  if (/ly$/.test(w) && w.length > 5) return w.slice(0, -2);
  if (/s$/.test(w) && !/ss$/.test(w)) return w.slice(0, -1);
  return w;
}

function tokens(text) {
  return String(text || "").toLowerCase().replace(/['’]s\b/g, "").split(/[^a-z0-9+#]+/).filter(Boolean)
    .map(stem).filter(function (w) { return w.length > 1 && !STOP.has(w); });
}

function pairs(toks) { const out = []; for (let i = 0; i + 1 < toks.length; i++) out.push(toks[i] + "_" + toks[i + 1]); return out; }

// Builds the search index once per document (kept in memory)
const INDEXES = new Map();
function buildIndex(doc) {
  const cached = INDEXES.get(doc.id);
  if (cached && cached.len === doc.text.length) return cached;
  const text = doc.text, size = 1100, step = 800, chunks = [];
  for (let start = 0; start < text.length; start += step) {
    // start at a line break so a chunk does not begin in the middle of a word
    let s = start; if (s > 0) { const nl = text.indexOf("\n", s); if (nl >= 0 && nl - s < 200) s = nl + 1; }
    const body = text.slice(s, s + size);
    const toks = tokens(body);
    const tf = new Map();
    toks.concat(pairs(toks)).forEach(function (t) { tf.set(t, (tf.get(t) || 0) + 1); });
    chunks.push({ start: s, text: body, tf: tf, len: toks.length || 1 });
  }
  const df = new Map();
  chunks.forEach(function (c) { c.tf.forEach(function (_, t) { df.set(t, (df.get(t) || 0) + 1); }); });
  const avg = chunks.reduce(function (n, c) { return n + c.len; }, 0) / Math.max(1, chunks.length);
  const index = { len: text.length, chunks: chunks, df: df, avg: avg };
  INDEXES.set(doc.id, index);
  if (INDEXES.size > 6) INDEXES.delete(INDEXES.keys().next().value);
  return index;
}

function bm25(index, queryTerms) {
  const N = index.chunks.length, k1 = 1.4, b = 0.7;
  const q = Array.from(new Set(queryTerms));
  return index.chunks.map(function (c) {
    let score = 0;
    q.forEach(function (t) {
      const f = c.tf.get(t); if (!f) return;
      const n = index.df.get(t) || 0;
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
      const weight = t.indexOf("_") >= 0 ? 1.6 : 1;                    // a matching pair of words is strong evidence
      score += weight * idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + b * c.len / index.avg)));
    });
    return score;
  });
}

function rank(index, queryText) {
  const toks = tokens(queryText);
  if (!toks.length) return [];
  const scores = bm25(index, toks.concat(pairs(toks)));
  return scores.map(function (s, i) { return { i: i, s: s }; }).filter(function (x) { return x.s > 0; }).sort(function (a, b) { return b.s - a.s; });
}

// the page number printed on the page itself (it can differ from the PDF page number)
function printedPage(doc, pdfPage) {
  if (!doc.pageStarts) return null;
  const from = doc.pageStarts[pdfPage - 1], to = doc.pageStarts[pdfPage] === undefined ? doc.text.length : doc.pageStarts[pdfPage];
  const lines = doc.text.slice(from, to).split("\n").map(function (l) { return l.trim(); }).filter(Boolean);
  const edge = lines.slice(-3).concat(lines.slice(0, 2));
  for (const l of edge) {
    const m = /^(?:page\s*)?(\d{1,3})$/i.exec(l);
    if (m) return Number(m[1]);
  }
  return null;
}

function pageOf(doc, offset) {
  if (!doc.pageStarts || !doc.pageStarts.length) return null;
  let page = 1;
  for (let i = 0; i < doc.pageStarts.length; i++) { if (doc.pageStarts[i] <= offset) page = i + 1; else break; }
  return page;
}

/* questions: [{ question, options[] }]   extra: optional list of extra search words (from the AI, second pass)
   returns passages: [{ start, text, heading, pdfPage, printedPage }] best first */
function findPassages(doc, questions, opts) {
  opts = opts || {};
  const maxChars = opts.maxChars || 11000, maxChunks = opts.maxChunks || 9;
  const index = buildIndex(doc);
  const fused = new Map();                      // chunk index -> fused score (reciprocal rank fusion)
  const add = function (ranked, weight) {
    ranked.slice(0, 12).forEach(function (r, pos) { fused.set(r.i, (fused.get(r.i) || 0) + weight / (6 + pos)); });
  };
  questions.forEach(function (q) {
    const stem = String(q.question || "").replace(/_{2,}|\.{3,}|…/g, " ");
    add(rank(index, stem + " " + (q.options || []).join(" ")), 1.0);          // everything together
    add(rank(index, stem), 1.0);                                              // the question alone
    (q.options || []).forEach(function (o) {
      if (/^none of|^all of/i.test(o)) return;
      add(rank(index, o + " " + stem), 0.8);                                  // each option with the question
      add(rank(index, o), 0.5);                                               // each option alone
    });
  });
  if (opts.extra) add(rank(index, opts.extra), 1.2);
  const order = Array.from(fused.entries()).sort(function (a, b) { return b[1] - a[1]; });
  const picked = [];
  let used = 0;
  for (const e of order) {
    const c = index.chunks[e[0]];
    if (picked.length >= maxChunks || used + c.text.length > maxChars) break;
    picked.push(c); used += c.text.length;
  }
  return picked.map(function (c) {
    let heading = "";
    (doc.items || []).forEach(function (i) { if (i.start <= c.start && i.title) heading = i.title; });
    const pdfPage = pageOf(doc, c.start);
    return { start: c.start, text: c.text, heading: heading, pdfPage: pdfPage, printedPage: pdfPage ? printedPage(doc, pdfPage) : null };
  });
}

module.exports = { findPassages, tokens, stem };
