/* =========================================================
   UNGLUE (server/unglue.js)
   Some PDFs store text without real spaces, so extraction gives "intoobjectcodebeforethe entireprogram".
   Searching that is hopeless. This splits glued words back into real words, using a list of common English
   words (words.txt, most common first) plus the words that the same document already spells correctly.
   Only long strange tokens are touched. Normal text is left as it is.
   ========================================================= */
"use strict";
const fs = require("fs");
const path = require("path");

let COST = null, MAXLEN = 0;
function loadCommon() {
  if (COST) return;
  COST = new Map();
  const words = fs.readFileSync(path.join(__dirname, "words.txt"), "utf8").split("\n");
  const logN = Math.log(words.length);
  words.forEach(function (w, i) { if (w) { COST.set(w, Math.log((i + 1) * logN)); MAXLEN = Math.max(MAXLEN, w.length); } });
  // a few words that matter for study material and are rare in general English
  ["algorithm", "compiler", "interpreter", "assembler", "pseudocode", "flowchart", "bytecode", "runtime", "boolean", "subscript", "recursion", "ram", "cpu", "html", "url"].forEach(function (w) { if (!COST.has(w)) COST.set(w, 8); });
}

// words this document already spells with proper spaces become cheap, so its own vocabulary wins
function learn(text) {
  loadCommon();
  const seen = new Map();
  (text.toLowerCase().match(/\b[a-z]{3,14}\b/g) || []).forEach(function (w) { seen.set(w, (seen.get(w) || 0) + 1); });
  const own = new Map();
  seen.forEach(function (n, w) { if (n >= 3) own.set(w, 1.5 / Math.log(n + 2)); });
  return own;
}

function splitToken(tok, own) {
  const low = tok.toLowerCase(), n = low.length;
  const best = new Array(n + 1).fill(Infinity), back = new Array(n + 1).fill(0);
  best[0] = 0;
  for (let i = 1; i <= n; i++) {
    for (let k = Math.max(0, i - Math.max(MAXLEN, 20)); k < i; k++) {
      const w = low.slice(k, i);
      let c = own.has(w) ? own.get(w) : COST.get(w);
      if (c === undefined) c = (i - k) === 1 && /[0-9]/.test(w) ? 3 : Infinity;
      if (best[k] + c < best[i]) { best[i] = best[k] + c; back[i] = k; }
    }
  }
  if (!isFinite(best[n])) return tok;               // cannot be split with known words: keep as is
  const parts = []; let i = n;
  while (i > 0) { parts.unshift(tok.slice(back[i], i)); i = back[i]; }
  return parts.join(" ");
}

function isKnown(low, own) { return COST.has(low) || own.has(low); }

// how glued is this text? (share of very long letter-only tokens)
function gluedShare(text) {
  const toks = text.match(/[A-Za-z]{2,}/g) || [];
  if (!toks.length) return 0;
  return toks.filter(function (t) { return t.length >= 17; }).length / toks.length;
}

// text: what to repair. own: (optional) words learned from the WHOLE document, so each page can be repaired alone
function unglue(text, own) {
  if (!own) { if (gluedShare(text) < 0.004) return text; own = learn(text); }   // clean text: leave it alone
  return text.replace(/[A-Za-z][A-Za-z']{7,}/g, function (tok) {
    const low = tok.toLowerCase();
    if (isKnown(low, own)) return tok;
    const out = splitToken(tok, own);
    const parts = out.split(" ");
    // a short strange word is split only when the pieces look like real words (not fragments)
    if (tok.length < 17 && (parts.length < 2 || tok.length / parts.length < 3.5)) return tok;
    return out;
  }).replace(/([a-z])([A-Z][a-z])/g, function (m, a, b) { return a + " " + b; })      // "wordWord" -> "word Word"
    .replace(/([a-z])([.,;:])([A-Za-z])/g, function (m, a, p, b) { return a + p + " " + b; });   // "line.Inthe" -> "line. Inthe"
}

// repairs a whole list of pages (used when a PDF is uploaded); returns the pages unchanged when the text is clean
function ungluePages(pages) {
  const all = pages.join("\n");
  if (gluedShare(all) < 0.004) return pages;
  const own = learn(all);
  return pages.map(function (p) { return unglue(p, own); });
}

module.exports = { unglue, ungluePages, gluedShare, learn };
