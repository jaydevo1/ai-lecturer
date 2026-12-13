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
const { ungluePages, gluedShare } = require("./unglue");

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
  if (/er$/.test(w) && w.length > 5) return w.slice(0, -2);              // linker -> link, loader -> load, compiler -> compil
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

// Some PDFs have words glued together. We repair a COPY of the text (stored documents are not touched) and keep
// the page boundaries, so page numbers stay right.
const PREPARED = new Map();
function prepare(doc) {
  const key = doc.id + ":" + doc.text.length;
  if (PREPARED.has(key)) return PREPARED.get(key);
  let out = doc;
  if (doc.pageStarts && gluedShare(doc.text) >= 0.004) {
    const old = doc.pageStarts;
    const pages = old.map(function (s, i) { return doc.text.slice(s, i + 1 < old.length ? old[i + 1] : doc.text.length); });
    const fixed = ungluePages(pages);
    let text = ""; const starts = [];
    fixed.forEach(function (p) { starts.push(text.length); text += p; });
    // headings: move each start to the same page and the same relative place on that page
    const items = (doc.items || []).map(function (it) {
      let pg = 0; for (let i = 0; i < old.length; i++) { if (old[i] <= it.start) pg = i; else break; }
      const len = (pg + 1 < old.length ? old[pg + 1] : doc.text.length) - old[pg];
      const frac = len ? (it.start - old[pg]) / len : 0;
      return Object.assign({}, it, { start: starts[pg] + Math.round(frac * fixed[pg].length) });
    });
    out = { id: doc.id, text: text, pageStarts: starts, items: items, pages: doc.pages, courseTitle: doc.courseTitle, name: doc.name };
  }
  PREPARED.set(key, out);
  if (PREPARED.size > 6) PREPARED.delete(PREPARED.keys().next().value);
  return out;
}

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

// the page number printed on the page itself (it can differ from the PDF page number).
// A number only counts when the pages next to it are numbered in sequence, so stray numbers are ignored.
function rawPrinted(doc, pdfPage) {
  if (!doc.pageStarts || pdfPage < 1 || pdfPage > doc.pageStarts.length) return null;
  const from = doc.pageStarts[pdfPage - 1], to = doc.pageStarts[pdfPage] === undefined ? doc.text.length : doc.pageStarts[pdfPage];
  const lines = doc.text.slice(from, to).split("\n").map(function (l) { return l.trim(); }).filter(Boolean);
  const edge = lines.slice(-3).concat(lines.slice(0, 2));
  for (const l of edge) {
    const m = /^(?:page\s*)?(\d{1,3})$/i.exec(l);
    if (m) return Number(m[1]);
  }
  return null;
}
function printedPage(doc, pdfPage) {
  const here = rawPrinted(doc, pdfPage);
  if (here === null) return null;
  const before = rawPrinted(doc, pdfPage - 1), after = rawPrinted(doc, pdfPage + 1);
  if ((before !== null && before + 1 === here) || (after !== null && after - 1 === here)) return here;
  return null;
}

function pageOf(doc, offset) {
  if (!doc.pageStarts || !doc.pageStarts.length) return null;
  let page = 1;
  for (let i = 0; i < doc.pageStarts.length; i++) { if (doc.pageStarts[i] <= offset) page = i + 1; else break; }
  return page;
}

// Where exactly is this quote? Returns { pdfPage, printedPage, heading } for the quote's own position, or null.
function locateInPassage(doc, chunk, quote, heading) {
  const text = chunk.text;
  // normalised copy of the text (letters and digits only), remembering where each character came from
  let norm = "", map = [], lastSpace = true;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i].toLowerCase();
    if (/[a-z0-9]/.test(ch)) { norm += ch; map.push(i); lastSpace = false; }
    else if (!lastSpace) { norm += " "; map.push(i); lastSpace = true; }
  }
  const q = String(quote || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  if (!q) return null;
  let at = norm.indexOf(q);
  if (at < 0) {
    // near match: the window of the passage that shares the most words with the quote
    const qw = q.split(" "), nw = norm.split(" "), qset = new Set(qw);
    let best = 0, bestAt = -1, pos = 0;
    const starts = nw.map(function (w) { const p = pos; pos += w.length + 1; return p; });
    for (let i = 0; i + qw.length <= nw.length; i++) {
      let hit = 0;
      for (let k = 0; k < qw.length; k++) if (qset.has(nw[i + k])) hit++;
      if (hit > best) { best = hit; bestAt = starts[i]; }
    }
    if (bestAt < 0 || best / qw.length < 0.6) return null;
    at = bestAt;
  }
  const offset = chunk.start + (map[Math.min(at, map.length - 1)] || 0);
  const pdfPage = pageOf(doc, offset);
  if (!pdfPage) return null;
  let h = heading;
  (doc.items || []).forEach(function (i) { if (i.start <= offset && i.title) h = i.title; });
  return { pdfPage: pdfPage, printedPage: printedPage(doc, pdfPage), heading: h };
}

/* questions: [{ question, options[] }]   extra: optional list of extra search words (from the AI, second pass)
   returns passages: [{ start, text, heading, pdfPage, printedPage }] best first */
function findPassages(rawDoc, questions, opts) {
  opts = opts || {};
  const doc = prepare(rawDoc);
  const maxChars = opts.maxChars || 13000, maxChunks = opts.maxChunks || 11;
  const index = buildIndex(doc);
  const fused = new Map();                      // chunk index -> fused score (reciprocal rank fusion)
  const reserved = [];                          // the best passage for each option on its own is always kept
  const add = function (ranked, weight) {
    ranked.slice(0, 12).forEach(function (r, pos) { fused.set(r.i, (fused.get(r.i) || 0) + weight / (6 + pos)); });
  };
  questions.forEach(function (q) {
    const stem = String(q.question || "").replace(/_{2,}|\.{3,}|…/g, " ");
    add(rank(index, stem + " " + (q.options || []).join(" ")), 1.0);          // everything together
    add(rank(index, stem), 1.0);                                              // the question alone
    (q.options || []).forEach(function (o) {
      if (/^none of|^all of/i.test(o)) return;
      add(rank(index, o + " " + stem), 0.7);                                  // each option with the question
      const alone = rank(index, o);
      add(alone, 1.2);                                                        // each option alone
      if (alone.length && tokens(o).length) reserved.push({ i: alone[0].i, s: alone[0].s });
    });
  });
  if (opts.extra) add(rank(index, opts.extra), 1.2);
  const order = Array.from(fused.entries()).sort(function (a, b) { return b[1] - a[1]; });
  const picked = [];
  let used = 0;
  reserved.sort(function (a, b) { return b.s - a.s; }).slice(0, 4).forEach(function (r) {      // the 4 most distinctive options
    const c = index.chunks[r.i];
    if (picked.indexOf(c) < 0 && picked.length < maxChunks - 4) { picked.push(c); used += c.text.length; }
  });
  for (const e of order) {
    if (picked.indexOf(index.chunks[e[0]]) >= 0) continue;
    const c = index.chunks[e[0]];
    if (picked.length >= maxChunks || used + c.text.length > maxChars) break;
    picked.push(c); used += c.text.length;
  }
  return picked.map(function (c) {
    let heading = "";
    (doc.items || []).forEach(function (i) { if (i.start <= c.start && i.title) heading = i.title; });
    const pdfPage = pageOf(doc, c.start);
    return { start: c.start, text: c.text, heading: heading, pdfPage: pdfPage, printedPage: pdfPage ? printedPage(doc, pdfPage) : null,
      // the exact place of a quote inside this passage (a passage can run over several pages, so its first page is often wrong)
      locate: function (quote) { return locateInPassage(doc, c, quote, heading); } };
  });
}

// The whole course as passages (when it is small enough to send), so the AI can see definitions, tables and examples together.
// Returns null when the course is longer than maxChars.
function wholeDoc(rawDoc, maxChars) {
  const doc = prepare(rawDoc);
  if (!doc.text || doc.text.length > maxChars) return null;
  const out = [];
  const PIECE = 7000;
  let at = 0;
  while (at < doc.text.length) {
    let end = Math.min(doc.text.length, at + PIECE);
    if (end < doc.text.length) { const nl = doc.text.lastIndexOf("\n", end); if (nl > at + PIECE * 0.6) end = nl; }
    const chunk = { start: at, text: doc.text.slice(at, end) };
    let heading = "";
    (doc.items || []).forEach(function (i) { if (i.start <= chunk.start && i.title) heading = i.title; });
    const pdfPage = pageOf(doc, chunk.start);
    out.push({ start: chunk.start, text: chunk.text, heading: heading, pdfPage: pdfPage, printedPage: pdfPage ? printedPage(doc, pdfPage) : null,
      locate: (function (c, h) { return function (quote) { return locateInPassage(doc, c, quote, h); }; })(chunk, heading) });
    at = end;
  }
  return out;
}

// How well does a course match these questions? (used to notice that the wrong course was chosen)
// Average of each question's best passage score, using only the question's distinctive words.
function matchScore(rawDoc, questions) {
  const index = buildIndex(prepare(rawDoc));
  let sum = 0;
  questions.forEach(function (q) {
    const r = rank(index, String(q.question || "") + " " + (q.options || []).join(" "));
    sum += r.length ? r[0].s : 0;
  });
  return sum / Math.max(1, questions.length);
}

module.exports = { wholeDoc, findPassages, matchScore, tokens, stem };
