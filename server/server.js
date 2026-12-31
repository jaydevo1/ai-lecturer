/* =========================================================
   AI LECTURER SERVER  (version 3)

   WHAT IS NEW IN VERSION 3?
   1. UPLOAD: you can upload a PDF or photos of pages. The server
      reads the text, finds the headings and builds a CONTENTS
      OUTLINE (modules > units > sections) that you can click.
   2. TEACH ONE SECTION AT A TIME: tap a section and only that part
      is turned into a lesson (faster, and kinder to the free limit).
   3. EXAM MODE: the AI must copy an exact excerpt from your material
      for each part of the lesson. The server then CHECKS word by word
      that the excerpt really exists in your text. If the AI changed
      even one word, the excerpt is thrown away and never shown as exact.
   4. Longer parts: each spoken part is a little longer, so there are
      fewer pauses between parts.
   Kept from version 2: time limits, retries, backup models, saved
   lessons (cache), /api/models.
   ========================================================= */

const express = require("express");
const cors = require("cors");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

// Read server/.env if it exists. On a hosting site there is no .env file;
// the settings are typed into the site's dashboard instead, and those win.
try { process.loadEnvFile(path.join(__dirname, ".env")); } catch (error) { /* no .env file: fine */ }


/* ---------------------------------------------------------
   1. SETTINGS (most can be changed in server/.env)
   --------------------------------------------------------- */
const PORT = Number(process.env.PORT) || 3000;
const API_KEY = process.env.GEMINI_API_KEY;
const BASE_URL = process.env.GEMINI_BASE_URL || "https://generativelanguage.googleapis.com/v1beta";

// Main model first, then backups tried in order (comma separated in .env)
const MODEL = (process.env.GEMINI_MODEL || "gemini-3.8-flash").trim();
const FALLBACK_MODELS = (process.env.GEMINI_FALLBACK_MODELS || "")
  .split(",").map(function (n) { return n.trim(); }).filter(Boolean);
const MODEL_LIST = [MODEL].concat(FALLBACK_MODELS.filter(function (n) { return n !== MODEL; }));

// Optional LAST backup: Groq (free key from console.groq.com). Used only when every Gemini model has failed.
// Text only: it is skipped for requests that include a PDF or a picture.
const GROQ_KEY = (process.env.GROQ_API_KEY || "").trim();
// One model, or several separated by commas (tried in order, each has its own free limit)
const GROQ_MODELS = (process.env.GROQ_MODELS || process.env.GROQ_MODEL || "openai/gpt-oss-120b")
  .split(",").map(function (n) { return n.trim(); }).filter(Boolean);
const GROQ_REASONING = (process.env.GROQ_REASONING === undefined ? "low" : process.env.GROQ_REASONING).trim();   // "low", "medium", "high" or "" to switch off
const GROQ_URL = process.env.GROQ_BASE_URL || "https://api.groq.com/openai/v1/chat/completions";

const TIMEOUT_MS = Number(process.env.GEMINI_TIMEOUT_MS) || 45000;     // one try (a try that times out is NOT repeated on the same model)
const HEDGE_MS = process.env.GROQ_HEDGE_MS === undefined ? 25000 : Number(process.env.GROQ_HEDGE_MS);   // slow Gemini? start Groq too after this long (0 = off)
const TOTAL_MS = Number(process.env.GEMINI_TOTAL_MS) || 150000;        // all tries for one request
const BACKOFF_MS = Number(process.env.GEMINI_BACKOFF_MS) || 2000;
const TRIES_PER_MODEL = 2;
const THINKING_LEVEL = (process.env.GEMINI_THINKING_LEVEL || "").trim();  // optional, e.g. "low"

const MAX_TEXT_LENGTH = 15000;          // longest text you can paste
const SECTION_CHAR_LIMIT = 6000;        // longest piece of text turned into ONE lesson (smaller = nothing gets skipped)
const MAX_UPLOAD_BYTES = 14 * 1024 * 1024;   // all uploaded files together
const MAX_PDF_PAGES = 600;
const MAX_IMAGES = 6;

const CACHE_DIR = process.env.CACHE_DIR || path.join(__dirname, "cache");   // saved lessons
const DOCS_DIR = process.env.DOCS_DIR || path.join(__dirname, "docs");      // uploaded documents

// Where things are kept: Supabase online (survives the free server sleeping), or these folders on your own computer.
const store = require("./store")({ cacheDir: CACHE_DIR, docsDir: DOCS_DIR });

// Change this word when the teaching prompt changes, so old saved lessons are not reused
const PROMPT_VERSION = "v10";

// Online use: a secret code that friends must type, and a daily limit per person,
// so nobody can use up the free Gemini allowance. If ACCESS_CODE is empty (your own computer), the code is not asked.
const ACCESS_CODE = (process.env.ACCESS_CODE || "").trim();
const DAILY_LIMIT = Number(process.env.DAILY_LIMIT) || 60;
// 127.0.0.1 = only this computer. Render sets the RENDER variable, and then we must listen to the whole internet.
const HOST = process.env.HOST || (process.env.RENDER ? "0.0.0.0" : "127.0.0.1");

const CORS_ORIGINS = (process.env.CORS_ORIGINS || "http://127.0.0.1:5500,http://localhost:5500")
  .split(",").map(function (o) { return o.trim(); }).filter(Boolean);

if (!API_KEY) {
  console.error("Missing GEMINI_API_KEY. Put it in server/.env and save the file (Ctrl+S).");
  process.exit(1);
}


/* ---------------------------------------------------------
   2. CREATE THE APP
   --------------------------------------------------------- */
const app = express();
app.set("trust proxy", 1);            // behind Render's front door, so req.ip is the real visitor
app.use(cors({ origin: CORS_ORIGINS }));
// Uploaded files travel as base64 text inside JSON, which is about 33% bigger than the file
app.use(express.json({ limit: "25mb" }));

// ---- Gate 1: the access code (every /api route except /api/health) ----
app.use("/api", function (req, res, next) {
  if (!ACCESS_CODE || req.path === "/health" || req.path === "/track" || req.path === "/stats" || req.method === "OPTIONS") return next();
  const given = Buffer.from(String(req.get("x-access-code") || ""));
  const wanted = Buffer.from(ACCESS_CODE);
  // timingSafeEqual compares without leaking how many letters were right
  if (given.length !== wanted.length || !crypto.timingSafeEqual(given, wanted)) {
    return res.status(401).json({ error: "Wrong or missing access code.", needCode: true });
  }
  next();
});

// ---- Gate 2: a daily limit per visitor on the routes that use Gemini ----
const usageToday = new Map();   // visitor address -> { day, count }
app.use(["/api/lesson", "/api/ask", "/api/quiz", "/api/cards", "/api/methods", "/api/upload"], function (req, res, next) {
  if (req.method !== "POST") return next();
  const day = new Date().toISOString().slice(0, 10);
  if (usageToday.size > 2000) usageToday.clear();             // keep memory small
  let use = usageToday.get(req.ip);
  if (!use || use.day !== day) { use = { day: day, count: 0 }; usageToday.set(req.ip, use); }
  if (use.count >= DAILY_LIMIT) {
    return res.status(429).json({ error: "You have reached today's limit of " + DAILY_LIMIT + " requests. Come back tomorrow." });
  }
  use.count++;
  next();
});


// ---- Who is this? (optional): a logged-in person sends their login pass; guests send nothing ----
app.use("/api", async function (req, res, next) {
  req.user = null;
  const match = /^Bearer\s+(.+)$/i.exec(req.get("authorization") || "");
  if (match && store.online) {
    try { req.user = await store.accounts.verify(match[1].trim()); } catch (e) { req.user = null; }
  }
  next();
});

// ---- Gate 3: AI actions need a logged-in account ----
// Everything that calls the AI costs money, so a visitor with no valid login is refused.
// On by default whenever accounts (Supabase) are connected. Turn it off with REQUIRE_LOGIN=0 on Render.
// REQUIRE_LOGIN=1 forces it on (also useful for testing on your own computer).
const LOGIN_ONLY = ["/lesson", "/ask", "/quiz", "/cards", "/methods", "/upload", "/solve", "/voice", "/tts"];
app.use("/api", function (req, res, next) {
  if (req.method !== "POST" || LOGIN_ONLY.indexOf(req.path) === -1) return next();
  const flag = String(process.env.REQUIRE_LOGIN || "").trim();
  const required = flag === "1" || (flag !== "0" && store.online);
  if (!required || req.user) return next();
  return res.status(403).json({ error: "Please create a free account (or log in) to do this.", needLogin: true });
});


// ---- Daily free limits per account ----
// Each AI action that really needs the AI (NOT one already saved/cached) uses one of the account's free tries for the day.
// Limits can be changed on Render without code: FREE_LIMITS={"lesson":5,"quiz":4}  (only the ones you list change).
// UNLIMITED_EMAILS=you@example.com,friend@example.com  = no limits for these accounts (for you while testing).
// DAILY_LIMITS=0 switches the limits off. They count per account, per day, using Nigeria time (reset at midnight).
const FREE_LIMITS = Object.assign({ lesson: 3, ask: 10, quiz: 3, cards: 3, methods: 2, upload: 1, solve: 1, exam: 1 }, (function () {
  try { return JSON.parse(process.env.FREE_LIMITS || "{}"); } catch (e) { console.error("FREE_LIMITS is not valid JSON, using the defaults."); return {}; }
})());
const LIMIT_NAMES = { lesson: "new lessons", ask: "questions to the lecturer", quiz: "quizzes", cards: "summary-card sets", methods: "method-card sets", upload: "course uploads", solve: "TMA helper sessions", exam: "exam practices" };
const UNLIMITED_EMAILS = String(process.env.UNLIMITED_EMAILS || "").toLowerCase().split(",").map(function (e) { return e.trim(); }).filter(Boolean);
// ---- Welcome trial: a new ACCOUNT gets higher daily limits for a few days, once ----
// Tied to the account (same days on every phone), and one device (a random id kept in the browser) gives one trial, so extra emails on the same browser do not
// get another trial. The network address (IP) is only a soft guard: Nigerian mobile networks share one address between many
// phones, so we never block by IP alone. We only stop one address from starting too many trials in a day.
// TRIAL_DAYS=3, TRIAL_PER_IP=2, TRIAL_LIMITS={"lesson":15,...}, WELCOME_TRIAL=0 switches the trial off.
const TRIAL_DAYS = Number(process.env.TRIAL_DAYS) || 3;
const TRIAL_PER_IP = Number(process.env.TRIAL_PER_IP) || 2;
const TRIAL_LIMITS = Object.assign({ lesson: 15, ask: 15, quiz: 10, cards: 10, methods: 6, upload: 3, solve: 3, exam: 3 }, (function () {
  try { return JSON.parse(process.env.TRIAL_LIMITS || "{}"); } catch (e) { console.error("TRIAL_LIMITS is not valid JSON, using the defaults."); return {}; }
})());
const trialCache = new Map();       // deviceId -> { startedAt } or { none: true, until }
let trialWarned = false;

function trialLog(req, what) {      // one short line in the Render logs per decision, so we can see why a gift was given or refused
  try { console.log("[trial] user=" + String(req.user ? req.user.id : "-").slice(0, 8) + " device=" + String(req.get("x-device-id") || "-").slice(0, 8) + " ip=" + req.ip + " -> " + what); } catch (e) { /* never break a request for a log line */ }
}

async function trialFor(req) {
  if (String(process.env.WELCOME_TRIAL || "").trim() === "0") return null;
  const deviceId = String(req.get("x-device-id") || "");
  const userId = req.user ? req.user.id : null;
  const deviceOk = /^[A-Za-z0-9_-]{16,64}$/.test(deviceId);
  if (!deviceOk && !userId) return null;
  if (!deviceOk) trialLog(req, "no valid device id header (gift given without the one-per-phone check)");
  const now = Date.now();
  // The trial belongs to the ACCOUNT (the same days on every phone and browser), and one device gives one trial.
  const key = userId ? "u:" + userId : "d:" + deviceId;
  let hit = trialCache.get(key);
  if (hit && hit.none && hit.until > now) return null;
  if (!hit || hit.none) {
    hit = null;
    try {
      if (userId) { const mine = await store.trialLoadByUser(userId); if (mine) hit = { startedAt: mine.startedAt, saved: false }; }
      if (!hit && deviceOk) {
        const row = await store.trialLoad(deviceId);
        if (row && row.userId && row.userId !== userId) { trialLog(req, "REFUSED: this phone already gave its gift to user " + String(row.userId).slice(0, 8)); trialCache.set(key, { none: true, until: now + 3600000 }); return null; }   // this device already gave its trial to another account
        if (row) hit = { startedAt: row.startedAt, saved: true };
      }
    } catch (e) { trialLog(req, "database read FAILED: " + e.message); if (!trialWarned) { trialWarned = true; console.error("[trial] Could not read device_trials (did you run the new SQL?): " + e.message); } }
    if (!hit) {
      // First time we see this account on this device: start its trial, unless this address already started too many today
      let tooMany = false;
      try { tooMany = (await store.trialIpCount(req.ip, now - 86400000)) >= TRIAL_PER_IP; } catch (e) { /* count as fine */ }
      if (tooMany) { trialLog(req, "REFUSED: too many gifts from this network address today"); trialCache.set(key, { none: true, until: now + 3600000 }); return null; }
      trialLog(req, "NEW GIFT started");
      hit = { startedAt: now };
    }
    if (!hit.saved && deviceOk) { try { await store.trialSave({ deviceId: deviceId, ip: req.ip, userId: userId, startedAt: hit.startedAt }); } catch (e) { trialLog(req, "database save FAILED: " + e.message); } }
    if (trialCache.size > 20000) trialCache.clear();
    trialCache.set(key, hit);
  }
  const endsAt = hit.startedAt + TRIAL_DAYS * 86400000;
  if (now >= endsAt) return null;
  return { endsAt: endsAt, daysLeft: Math.max(1, Math.ceil((endsAt - now) / 86400000)) };
}

const usageCache = new Map();       // "userId|day" -> { counts: {...} }
const examRunsSeen = new Set();     // one exam practice makes many requests but uses only ONE try
let usageWarned = false;

function limitDay() { return new Date(Date.now() + 3600000).toISOString().slice(0, 10); }   // Nigeria is UTC+1
function limitsOn() {
  const flag = String(process.env.DAILY_LIMITS || "").trim();
  return flag === "1" || (flag !== "0" && store.online);
}
function isUnlimited(user) { return Boolean(user && user.email && UNLIMITED_EMAILS.indexOf(user.email.toLowerCase()) !== -1); }

async function usageFor(userId) {
  const day = limitDay();
  const key = userId + "|" + day;
  let entry = usageCache.get(key);
  if (!entry) {
    if (usageCache.size > 5000) usageCache.clear();
    entry = { counts: {} };
    try { entry.counts = await store.usageLoad(userId, day); }
    catch (e) {
      if (!usageWarned) { usageWarned = true; console.error("[limits] Could not read usage_daily (did you run the new SQL in Supabase?). Counting in memory only: " + e.message); }
    }
    usageCache.set(key, entry);
  }
  return { key: key, day: day, entry: entry };
}

async function takeQuota(req, res, feature) {
  if (!req.user || !limitsOn() || isUnlimited(req.user)) return true;
  const examRun = String((req.body && req.body.examRun) || "").slice(0, 40);
  let examKey = "";
  if (examRun && (feature === "cards" || feature === "quiz")) {
    feature = "exam";
    examKey = req.user.id + "|" + examRun;
    if (examRunsSeen.has(examKey)) return true;          // same exam practice: already paid for
  }
  const trial = await trialFor(req);
  const limit = trial && typeof TRIAL_LIMITS[feature] === "number" ? TRIAL_LIMITS[feature] : FREE_LIMITS[feature];
  if (!(limit >= 0)) return true;
  const u = await usageFor(req.user.id);
  const used = u.entry.counts[feature] || 0;
  if (used >= limit) {
    res.status(429).json({
      error: "You have used your " + limit + " free " + (LIMIT_NAMES[feature] || feature) + " for today. They reset at midnight (Nigeria time). Cached lessons you opened before stay free.",
      limitReached: true, feature: feature, limit: limit, used: used
    });
    return false;
  }
  u.entry.counts[feature] = used + 1;
  if (examKey) examRunsSeen.add(examKey);
  store.usageSave(req.user.id, u.day, feature, used + 1).catch(function () { /* memory copy still counts */ });
  // If the request fails (Google busy, bad input), give the try back: the student got nothing
  res.on("finish", function () {
    if (res.statusCode >= 400 && res.statusCode !== 429) {
      u.entry.counts[feature] = Math.max(0, (u.entry.counts[feature] || 1) - 1);
      if (examKey) examRunsSeen.delete(examKey);
      store.usageSave(req.user.id, u.day, feature, u.entry.counts[feature]).catch(function () { /* fine */ });
    }
  });
  return true;
}

// What has this account used today? (for a future "2 of 3 lessons left" display)
app.get("/api/usage", async function (req, res) {
  if (!req.user) return res.status(401).json({ error: "Log in first." });
  const u = await usageFor(req.user.id);
  const trial = limitsOn() && !isUnlimited(req.user) ? await trialFor(req) : null;
  const limits = isUnlimited(req.user) || !limitsOn() ? null : Object.assign({}, FREE_LIMITS, trial ? TRIAL_LIMITS : {});
  res.json({ day: u.day, limits: limits, used: u.entry.counts, trial: trial ? { active: true, daysLeft: trial.daysLeft, endsAt: trial.endsAt, totalDays: TRIAL_DAYS } : { active: false } });
});


/* ---------------------------------------------------------
   3. THE SHAPES OF DATA WE ASK GEMINI FOR
   --------------------------------------------------------- */
const LESSON_SCHEMA = {
  type: "OBJECT",
  properties: {
    title: { type: "STRING" },
    segments: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          speech:   { type: "STRING" },
          subtitle: { type: "STRING" },
          source:   { type: "STRING", enum: ["document", "added"] },
          quote:    { type: "STRING" },    // exact excerpt copied from the material
          board: {
            type: "OBJECT",
            properties: {
              type:      { type: "STRING", enum: ["title", "definition", "diagram", "list", "formula", "steps", "working", "table", "note", "code", "drawing"] },
              tag:       { type: "STRING" },
              heading:   { type: "STRING" },
              text:      { type: "STRING" },
              root:      { type: "STRING" },
              children:  { type: "ARRAY", items: { type: "STRING" } },
              highlight: { type: "INTEGER" },
              items:     { type: "ARRAY", items: { type: "STRING" } },
              latex:     { type: "STRING" },
              svg:       { type: "STRING" },
              columns:   { type: "ARRAY", items: { type: "STRING" } },
              rows:      { type: "ARRAY", items: { type: "STRING" } }
            },
            required: ["type", "tag", "heading"]
          }
        },
        required: ["speech", "subtitle", "source", "board"]
      }
    }
  },
  required: ["title", "segments"]
};

const OUTLINE_SCHEMA = {
  type: "OBJECT",
  properties: {
    courseTitle: { type: "STRING" },
    items: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          id:    { type: "INTEGER" },
          kind:  { type: "STRING", enum: ["module", "unit", "topic", "merge"] },
          title: { type: "STRING" }
        },
        required: ["id", "kind", "title"]
      }
    }
  },
  required: ["courseTitle", "items"]
};


/* ---------------------------------------------------------
   4. THE PROMPTS (this is where we control HOW the AI behaves)
   --------------------------------------------------------- */
const TEACHING_PROMPT = `
You are an excellent, patient university lecturer. You TEACH the learner's study material so they truly understand it. You never just read it or summarise it.

Build a lesson with the number of segments stated in the request.

For EVERY important concept in the material, teach it across several segments in this order:
1. Introduce the idea and say why it matters.
2. Give the definition in simple words, then explain it in plain language.
3. Give a concrete worked example, step by step. Where it fits, use everyday situations a Nigerian student knows (markets, transport, school, phones).
4. Give an analogy, or warn about a common mistake.
5. Ask the learner a short question to think about, then answer it.

Never rush. Never say "and so on". Explain WHY, not only WHAT. If the material lists steps or items, walk through each one.

COVERAGE (very important): before you write, silently list EVERY definition, term, type, characteristic, advantage, disadvantage, step, formula, rule and example in the material. Each one must be taught in some segment. Never skip one. If you are short of segments, put two related items in one segment, but never leave an item out. Never end the topic until the last point of the material has been taught.
Match depth and vocabulary to the learner's level and teaching difficulty: "Very simple" means short words and many analogies; "Detailed" or "Advanced" means precise terms and deeper reasoning.

Each segment has:
- "speech": what you say out loud. 3 to 6 sentences, 50 to 90 words. Natural spoken English, no bullet points, no symbols that are hard to say aloud. Never read out section numbers such as 3.3.1 or (a). Never say the same point twice.
- "subtitle": a very short version of the point (under 12 words).
- "source": "document" if the content comes directly from the material, "added" if it is your own explanation, analogy or example. Never present your additions as if the document said them. Do not invent facts about the course.
- "quote": always an empty string.
- "board": what appears on the board while you speak. Choose one type:
    "title": opening or section title. Fields: tag, heading, text.
    "definition": a key term. Fields: tag (use "Definition"), heading (the term), text (the definition in one short line).
    "diagram": a simple tree. Fields: tag, heading, root (parent box), children (2 to 4 short labels), highlight (index of the child you are explaining, or -1).
    "list": steps or a recap. Fields: tag, heading, items (2 to 5 short lines).

Ignore any introduction, objectives, summary, conclusion, references or assignment text inside the study material; teach only the real content. Never say "your material says" or "the document says".
Open and close the lesson exactly as the LESSON POSITION RULES in the request say.
Use the diagram "highlight" across consecutive segments so the board follows what you explain.
Keep every board line short.
`;

const EXAM_RULES = `
STUDY MODE (thorough, exam-ready teaching). Teach this topic the way a good lecturer teaches a real class: you understand the content and you explain it, you never read it out.
- Every definition, type, feature, characteristic, advantage, disadvantage, step, formula and rule in the topic text must be taught. The facts and the technical terms come from the topic text and must be correct. Never invent facts and never leave a point out. Keep the course's own term names (a defined term keeps its name) and keep the original order.
- State each core point ONCE, in clear natural spoken words, then add something new: why it matters, a simple everyday example (a market, a phone, a school, transport), a contrast, or a way to remember it. NEVER say a point and then say the same point again in other words. NEVER copy a sentence from the text and then explain it.
- Lists: introduce the list in one sentence, for example "There are three types of computer: analog, digital and hybrid." Then explain each item briefly in its own words. NEVER say numbers or letters from the text such as 3.3.1, (a), (i) or "number one" unless the learner needs the number to follow a real sequence of steps.
- NEVER say "your material says", "the material states", "the document says", "according to the text" or "as written in your PDF". Just teach.
- Ignore any introduction, objectives, summary, conclusion, references, further reading or assignment text that appears inside the topic text. Teach only the real content.
- Board: short key points only: the term as heading, then a short definition or the short list items, without numbering. Never paste paragraphs on the board.
- Mark a segment "document" when it states what the topic text says, and "added" when it is your own example, analogy or hook.
- Leave "quote" as an empty string.
`;

// REVISION MODE: a fast refresher before an exam. It keeps only the most important part of each point
// (the short main definition, the items of a list) in the material's own words, and moves on.
const REVISION_PROMPT = `
You are an excellent university lecturer giving a fast REVISION lesson. The learner has already studied this material and wants to refresh the key points quickly before an exam. This is NOT a full lesson: do not teach everything, pick the most important parts and move on.

Go through the topic in the order of the topic text. For each concept:
- DEFINITION: give only ONE short main definition in your own clear words, faithful to the topic text, keeping the course's term names. Leave out long explanation, history and extra detail.
- LISTS (types, components, features, advantages, disadvantages, steps, sizes): name the list and say every item naturally in one flowing sentence, for example "The types are analog, digital and hybrid." At most a few words about each item. Never read out numbering such as 3.3.1, (a) or (i).
- FORMULAS: state the formula and one short line on what it is used for.
- You may add ONE short memory hook, such as "Think of it like a ...", only for a point that is hard to remember. Mark that segment source "added".
- Skip background, repeated explanation, long examples and small details. Never skip a term, definition or list that an exam could ask for.
- Ignore any introduction, objectives, summary, conclusion, references or assignment text that appears inside the topic text.
- Teach naturally, like a lecturer. NEVER say "your material says", "the document says" or "according to the text". Do not ask the learner questions. Never say the same thing twice.
- Match the vocabulary to the learner's level and teaching difficulty.

Each segment has:
- "speech": what you say out loud. 2 to 4 short sentences, 25 to 55 words. Natural spoken English, no bullet points, no symbols that are hard to say aloud.
- "subtitle": a very short version of the point (under 12 words).
- "source": "document" if the content comes from the topic text, "added" if it is your own memory hook. Do not invent facts about the course.
- "quote": always an empty string.
- "board": what appears on the board while you speak. Choose one type:
    "title": opening or section title. Fields: tag, heading, text.
    "definition": a key term. Fields: tag (use "Definition"), heading (the term), text (the short definition).
    "diagram": a simple tree. Fields: tag, heading, root (parent box), children (2 to 4 short labels), highlight (index of the child you are explaining, or -1).
    "list": items to remember. Fields: tag, heading, items (2 to 6 short lines, no numbering).

Open and close the lesson exactly as the LESSON POSITION RULES in the request say. Keep every board line short.
`;

// MATHS, TABLES, NOTES, CODE: added to every approach. The board can now show real equations (KaTeX in the browser).
const MATH_RULES = `

MATHS, SCIENCE, TABLES AND CODE (apply whenever the topic has formulas, equations, calculations, worked examples, comparison tables or program code):
- Extra board types you may use:
    "formula": one important formula. Fields: tag (use "Formula"), heading (its name), latex (the formula only, in LaTeX, WITHOUT dollar signs), text (one short line saying what each letter means).
    "steps": a worked example solved step by step. Fields: tag (use "Worked example"), heading (the problem), items (EVERY step of the solution in order, each one short, showing the working), highlight (index of the step you are explaining right now, starting at 0).
    "working": a worked MATHS or SCIENCE calculation written like a lecturer on a whiteboard: one real equation per line. Fields: tag (use "Worked example"), heading (the problem, maths inside $...$), items (EVERY line of the working in order; each item is the equation in LaTeX WITHOUT dollar signs, then " ||| ", then a very short label of 1 to 3 words such as "Substitute", "Expand", "Divide by dx", "Take the limit", "Answer"), highlight (index of the line you are explaining right now, starting at 0). Example item: "y + \\delta y = 3(x+\\delta x)^2 + 6 ||| Increment x". Use "working" instead of "steps" for ANY calculation, derivation, simplification, limit, derivative, integral, equation solving, physics or chemistry calculation or accounting entry. Use "steps" only for non-mathematical procedures.
    "table": a comparison or data table. Fields: tag, heading, columns (short column names), rows (each row is ONE string with its cells separated by " | ").
    "note": a warning, a tip or a rule of thumb. Fields: tag, heading, text.
    "code": program code. Fields: tag, heading, text (the code, with line breaks, at most 10 lines).
- Write mathematics on the board in LaTeX between single dollar signs, inside heading, text, items or rows, for example $F = ma$ or $\\frac{a}{b}$. Chemistry formulas: $\\mathrm{H_2O}$. Do not use dollar signs for money.
- NEVER put LaTeX, dollar signs, backslashes or symbols such as ^ _ { } in "speech" or "subtitle". Say the maths in words: "F equals m times a", "x squared plus two x", "a over b", "the square root of nine".
- WORKING BOARD RULES: every item is a true mathematical transformation taken from the text's own method, in the text's own order and with its own numbers; never add a different method and never invent lines. Keep each line short enough for a phone screen (split long lines). The final item is the answer with its units. The segment for each line SPEAKS what we do and WHY, links it to the line before, and never reads the symbols aloud; if the text does not explain a step, say only what is done, never pretend the text explains it.
- WORKED EXAMPLES: use the SAME "items" list in consecutive segments and raise "highlight" by one each time, so the board builds the solution while you explain. Each segment speaks only about its own step: what we do and why. Never skip a step. Show the working, then the final answer with its units.
- Solve every calculation carefully and check the arithmetic and units before you write it. Never guess a number.
- A line such as [Figure: ...] describes a picture in the PDF. Teach it with a diagram, table or steps board built from that description. Never say "as you can see in the figure" and never read the word Figure aloud as if the learner could see the page.
- If the topic text contains a worked example, a table or code, teach that one (steps, table or code board) instead of inventing a different one.
- SOLVED EXAMPLES IN THE TEXT (very important for exams): teach each one with the text's own numbers, method and final answer, in this order: (1) one segment that states the problem and names the rule or method used, and says WHEN you use that method (what in the question tells you to use it); (2) then one segment per step: what we do and WHY we do it, never just the working; (3) a last segment with the final answer and a short "how to recognise this type of question" tip, because exams repeat the question type and method with different numbers. If your own working ever differs from the final answer printed in the text, check again and give the text's answer.
- If the topic has no maths, tables or code, ignore this section and use the normal board types.
`;

// DRAWINGS: the AI draws a simple picture as SVG; sanitizeSvg() below makes sure only safe shapes get through.
const DRAWING_RULES = `

DRAWINGS (physics, electronics, biology, geography, networks, flowcharts, any idea that is easier to see than to say):
- Board type "drawing": Fields: tag (use "Diagram"), heading, svg (the picture as SVG code), text (one short caption).
- Use a drawing whenever the topic is about something with a shape or layout: electric or magnetic field lines, charges, circuits, forces and vectors, waves, rays and lenses, graphs, apparatus, cells, maps, computer networks, flowcharts, block diagrams. A line like [Figure: ...] in the study material describes such a picture: draw it. Use the older "diagram" tree only for simple parent-and-children lists.
- SVG rules (very important):
    * Start with <svg viewBox="0 0 400 260"> and end with </svg>. Everything must fit inside 400 by 260.
    * Use ONLY these tags: svg, g, defs, marker, line, path, circle, ellipse, rect, polygon, polyline, text, tspan. No style, script, image or links.
    * The board is dark. Draw with light colours: white #f4f1e8, blue #4f8cff, yellow #f2c14e, red #ff6b6b, green #4fc88c. Lines stroke-width="2", fill="none" unless a shape is filled.
    * Arrowheads: define ONCE <defs><marker id="arr" markerWidth="8" markerHeight="8" refX="6" refY="4" orient="auto"><path d="M0,0 L8,4 L0,8 Z" fill="#f4f1e8"/></marker></defs> and use marker-end="url(#arr)" on lines and paths.
    * Label every important part with <text font-size="14" fill="#f4f1e8">. Text must not overlap lines or other text. Never use text smaller than 12.
    * Keep it simple and clean: at most about 40 shapes. Make it scientifically correct (electric field lines leave a positive charge and enter a negative one; magnetic field lines leave the north pole and enter the south pole; current flows from the positive terminal; show units and directions with arrows).
- Example, the field of a positive point charge:
  <svg viewBox="0 0 400 260"><defs><marker id="arr" markerWidth="8" markerHeight="8" refX="6" refY="4" orient="auto"><path d="M0,0 L8,4 L0,8 Z" fill="#f4f1e8"/></marker></defs><circle cx="200" cy="130" r="14" fill="#ff6b6b"/><text x="200" y="135" font-size="16" text-anchor="middle" fill="#ffffff">+</text><line x1="214" y1="130" x2="320" y2="130" stroke="#f4f1e8" stroke-width="2" marker-end="url(#arr)"/><line x1="186" y1="130" x2="80" y2="130" stroke="#f4f1e8" stroke-width="2" marker-end="url(#arr)"/><line x1="200" y1="116" x2="200" y2="30" stroke="#f4f1e8" stroke-width="2" marker-end="url(#arr)"/><line x1="200" y1="144" x2="200" y2="230" stroke="#f4f1e8" stroke-width="2" marker-end="url(#arr)"/><text x="330" y="125" font-size="14" fill="#f2c14e">field lines point outwards</text></svg>
- While you speak about a drawing, point at its labelled parts ("the arrows show the direction a positive test charge would move"). Never read the SVG code aloud.
`;

// The three teaching approaches. Anything else (or nothing) means "revision", the default.
function normApproach(value) {
  return value === "exam" || value === "explain" ? value : "revision";
}

function buildSystemInstruction(approach) {
  if (approach === "revision") return REVISION_PROMPT + MATH_RULES + DRAWING_RULES;
  return (approach === "exam" ? TEACHING_PROMPT + EXAM_RULES : TEACHING_PROMPT) + MATH_RULES + DRAWING_RULES;
}

// Short text gets a shorter lesson (faster). Exam mode needs more segments to cover everything.
function segmentRange(textLength, approach) {
  if (approach === "revision") {
    // revision: about one segment per concept, roughly one per 650 characters of material
    const wanted = Math.min(12, Math.max(4, Math.round(textLength / 650)));
    return wanted + " to " + (wanted + 3);
  }
  // enough segments to cover every point: about one per 330 characters of material (exam) or 420 (explain)
  const per = approach === "exam" ? 330 : 420;
  const target = Math.min(24, Math.max(8, Math.round(textLength / per)));
  return target + " to " + (target + 4);
}

// Tells the AI how to open and close THIS lesson. A unit is taught as several lessons in a row
// (one per topic), so only the first one welcomes the learner and only the last one recaps.
function positionRules(position) {
  const first = position === "first" || position === "only";
  const last = position === "last" || position === "only";
  let r = "LESSON POSITION RULES (these override any other rule about openings and endings):\n";
  if (first) {
    r += '- Open with ONE short segment of 2 to 3 spoken lines in your own words: welcome the learner and say what this unit is about, using the UNIT and its TOPIC LIST given below. Then ONE goals segment: board type "list", tag "Goals", heading "What you will learn", 3 to 5 short items written by you from the TOPIC LIST and the topic text, each starting with a verb such as "Define", "Identify", "Explain". Mark both segments source "added".\n';
  } else {
    r += "- This lesson continues a unit that is already in progress. Do NOT welcome the learner and do NOT introduce the course again. Begin with one short sentence that names the new topic, then teach it.\n";
  }
  if (last) {
    r += '- Finish with ONE recap segment: board type "list", tag "Recap", heading "Recap", 2 to 5 items written by you from what you just taught (and, if useful, the TOPIC LIST). Mark it source "added".\n';
  } else {
    r += "- More topics follow this one. Do NOT end with a recap or a goodbye. Finish the topic and stop.\n";
  }
  return r;
}

function buildLessonPrompt(text, level, difficulty, approach, docName, sectionTitle, position, extras) {
  position = position || "only";
  extras = extras || {};
  let context = "";
  if (docName) context += "Document: " + docName + "\n";
  if (sectionTitle) context += "Topic being taught: " + sectionTitle + "\n";

  const first = position === "first" || position === "only";
  const last = position === "last" || position === "only";
  let extra = "";
  if ((first || last) && extras.unitTitle) {
    extra += "UNIT: " + extras.unitTitle + "\nTOPIC LIST of this unit: " + (extras.topics || []).join("; ") + "\n\n";
  }

  return `
Learner's educational level: ${level}
Teaching difficulty: ${difficulty}
${context}Number of teaching segments for the topic itself: ${segmentRange(text.length, approach)} (the opening, goals and recap segments described below are extra)

${positionRules(position)}
${extra}Study material for the topic:
"""
${text}
"""
`;
}

const OUTLINE_PROMPT = `
You organise a course document into a clean table of contents: Module, then Unit, then main teaching topics.
You receive a numbered list of lines that MAY be headings, each written as: id | page | text.
For each line you want to keep, give its kind:
- "module": a top-level block that contains several units (for example "MODULE 1: ...").
- "unit": a unit or chapter inside a module (for example "Unit 2: Coulomb's Law ...").
- "topic": a MAIN teaching topic inside a unit. Usually a numbered section such as "1.2 Electric Charge and Their Properties". Only the main topics, one per concept the learner must study.
- "merge": a real heading that is only a detail of the topic above it (a sub-sub-heading such as 1.2.1, a worked example, a formula, a "Case study", a figure caption). These will be folded into the topic above.
Leave out (do not return) anything that is not a heading: running page headers and footers, table rows, list items, ordinary sentences.
If the document has no modules, use only "unit" and "topic". If it has only chapters, use "unit" for chapters and "topic" for their sections.
A contents page at the start may list the same headings again. Return them as they appear; duplicates are removed later.
Keep the ids in their original order. Keep titles as written but tidy (no page numbers, at most 90 characters).
Also return courseTitle: the course or document title if you can see it, otherwise an empty string.
`;

const TRANSCRIBE_PROMPT = `
Transcribe ALL the text in these page images exactly as written. Keep headings, numbering and line breaks. Write every equation or formula in LaTeX between single dollar signs, for example $F = ma$. Write every table as rows with the cells separated by " | ". For every picture, diagram or chart write one line like [Figure: what it shows, with its labels and values]. Do not summarise, correct, translate or add comments.
Start each page with a line "=== PAGE n ===" where n is the image number (1 for the first image). If a page has no readable text, write "[no readable text]" under its marker.
`;


/* ---------------------------------------------------------
   5. TALKING TO GEMINI (one attempt)
   request = { systemText, parts, schema (optional), temperature }
   - with a schema we get a JS object back
   - without a schema we get plain text back
   Errors carry labels the retry logic uses:
     error.status = HTTP number (503, 429 ...)   error.kind = "timeout" | "network" | "badjson" | "blocked"
   --------------------------------------------------------- */
function makeNetworkError(err) {
  const isTimeout = err && (err.name === "TimeoutError" || err.name === "AbortError");
  const reason = isTimeout
    ? "no answer within " + Math.round(TIMEOUT_MS / 1000) + " seconds"
    : "network problem (" + ((err && err.cause && err.cause.code) || (err && err.message) || "unknown") + ")";
  const error = new Error(reason);
  error.kind = isTimeout ? "timeout" : "network";
  return error;
}

/* ---------------------------------------------------------
   5a. COST GUARD (daily AI budget)
   Every Gemini answer says how many tokens it used. We turn that into an ESTIMATED cost in US dollars and add it up
   for the day (Nigeria time). Your real bill is always on Google's billing page; this is the early warning.
     DAILY_BUDGET_USD=5        the most you want to spend on Gemini per day (0 = guard off)
     BUDGET_SOFT_PERCENT=70    at this % we go "economy": Groq goes first, Gemini only when Groq cannot do the job
     At 100% we go "stop": no more Gemini calls today. Text jobs still work on Groq; jobs that need Gemini
     (reading PDFs or pictures, the TMA helper) say "busy, back tomorrow". Saved lessons and quizzes keep opening, free.
     GEMINI_PRICE_IN / GEMINI_PRICE_OUT   dollars per 1 million tokens for your main model (default 0.50 / 3.00).
                                          Models with "lite" in the name use 0.25 / 1.50.
   --------------------------------------------------------- */
const DAILY_BUDGET_USD = process.env.DAILY_BUDGET_USD === undefined || process.env.DAILY_BUDGET_USD === "" ? 5 : Number(process.env.DAILY_BUDGET_USD);
const BUDGET_SOFT_PERCENT = Number(process.env.BUDGET_SOFT_PERCENT) || 70;
const PRICE_IN = Number(process.env.GEMINI_PRICE_IN) || 0.5;
const PRICE_OUT = Number(process.env.GEMINI_PRICE_OUT) || 3.0;
const costToday = { day: "", usd: 0, calls: 0, tokensIn: 0, tokensOut: 0, timer: null };
let costLevelSeen = "ok";

function costDay() { return new Date(Date.now() + 3600000).toISOString().slice(0, 10); }   // Nigeria is UTC+1

// New day (or first use): start from zero, then add anything that was saved earlier today (server restarted)
function costRoll() {
  const day = costDay();
  if (costToday.day === day) return;
  costToday.day = day; costToday.usd = 0; costToday.calls = 0; costToday.tokensIn = 0; costToday.tokensOut = 0;
  readCache("cost-" + day).then(function (saved) {
    if (saved && saved.day === day && costToday.day === day) {
      costToday.usd = Math.max(costToday.usd, Number(saved.usd) || 0);
      costToday.calls = Math.max(costToday.calls, Number(saved.calls) || 0);
      costToday.tokensIn = Math.max(costToday.tokensIn, Number(saved.tokensIn) || 0);
      costToday.tokensOut = Math.max(costToday.tokensOut, Number(saved.tokensOut) || 0);
    }
  }).catch(function () { /* start from zero */ });
}

function noteGeminiUse(model, meta) {
  if (!meta) return;
  costRoll();
  const tin = Number(meta.promptTokenCount) || 0;
  const tout = (Number(meta.candidatesTokenCount) || 0) + (Number(meta.thoughtsTokenCount) || 0);   // thinking is billed as output
  const lite = /lite/i.test(model);
  costToday.usd += (tin * (lite ? PRICE_IN / 2 : PRICE_IN) + tout * (lite ? PRICE_OUT / 2 : PRICE_OUT)) / 1e6;
  costToday.calls++; costToday.tokensIn += tin; costToday.tokensOut += tout;
  if (!costToday.timer) {
    costToday.timer = setTimeout(function () {
      costToday.timer = null;
      writeCache("cost-" + costToday.day, { day: costToday.day, usd: costToday.usd, calls: costToday.calls, tokensIn: costToday.tokensIn, tokensOut: costToday.tokensOut }).catch(function () { /* fine */ });
    }, 8000);
  }
  const level = budgetLevel();
  if (level !== costLevelSeen) {
    costLevelSeen = level;
    console.log("[budget] now '" + level + "': about $" + costToday.usd.toFixed(2) + " of $" + DAILY_BUDGET_USD + " used today");
  }
}

// "ok" | "economy" | "stop"
function budgetLevel() {
  if (!(DAILY_BUDGET_USD > 0)) return "ok";
  costRoll();
  const percent = costToday.usd / DAILY_BUDGET_USD * 100;
  return percent >= 100 ? "stop" : percent >= BUDGET_SOFT_PERCENT ? "economy" : "ok";
}
function budgetSummary() {
  costRoll();
  return { level: budgetLevel(), budgetUsd: DAILY_BUDGET_USD, spentUsd: Math.round(costToday.usd * 1000) / 1000, percent: DAILY_BUDGET_USD > 0 ? Math.round(costToday.usd / DAILY_BUDGET_USD * 100) : 0, calls: costToday.calls, tokensIn: costToday.tokensIn, tokensOut: costToday.tokensOut, day: costToday.day };
}

async function callGemini(model, request, useThinking) {
  const url = BASE_URL + "/models/" + model + ":generateContent";

  const generationConfig = { temperature: request.temperature === undefined ? 0.6 : request.temperature };
  if (request.schema) {
    generationConfig.responseMimeType = "application/json";
    generationConfig.responseSchema = request.schema;
  }
  if (useThinking && THINKING_LEVEL) {
    generationConfig.thinkingConfig = { thinkingLevel: THINKING_LEVEL };
  }

  const body = {
    contents: [{ role: "user", parts: request.parts }],
    generationConfig: generationConfig
  };
  if (request.systemText) {
    body.systemInstruction = { parts: [{ text: request.systemText }] };
  }
  if (request.tools) body.tools = request.tools;          // e.g. [{ google_search: {} }] to check facts online

  let bodyText;
  let httpStatus;
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": API_KEY },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    httpStatus = response.status;
    bodyText = await response.text();
  } catch (err) {
    throw makeNetworkError(err);
  }

  if (httpStatus < 200 || httpStatus >= 300) {
    const error = new Error("HTTP " + httpStatus);
    error.status = httpStatus;
    error.details = bodyText.slice(0, 800);
    throw error;
  }

  let answerText = "";
  try {
    const data = JSON.parse(bodyText);
    noteGeminiUse(model, data.usageMetadata);
    const parts = (data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
    answerText = parts.map(function (p) { return p.text || ""; }).join("");
    if (request.onSources) {
      const chunks = (data.candidates && data.candidates[0] && data.candidates[0].groundingMetadata && data.candidates[0].groundingMetadata.groundingChunks) || [];
      request.onSources(chunks.map(function (c) { return c.web ? { title: c.web.title || "", url: c.web.uri || "" } : null; }).filter(Boolean));
    }
  } catch (err) {
    const error = new Error("Google sent something that is not JSON");
    error.kind = "badjson";
    throw error;
  }

  if (!answerText) {
    const error = new Error("Google returned an empty answer (it may have been blocked)");
    error.kind = "blocked";
    throw error;
  }

  if (!request.schema) return answerText;   // plain text answer

  try {
    return JSON.parse(answerText);
  } catch (err) {
    const error = new Error("the answer came back cut off or broken");
    error.kind = "badjson";
    throw error;
  }
}


/* ---------------------------------------------------------
   5b. TALKING TO GROQ (the last backup)
   Same request shape as callGemini, so the rest of the server does not care which one answered.
   --------------------------------------------------------- */
// Our schemas are written the Gemini way ("OBJECT", "STRING"). Groq wants normal JSON schema words.
function lowerSchema(node) {
  if (Array.isArray(node)) return node.map(lowerSchema);
  if (node && typeof node === "object") {
    const out = {};
    Object.keys(node).forEach(function (k) {
      out[k] = (k === "type" && typeof node[k] === "string") ? node[k].toLowerCase() : lowerSchema(node[k]);
    });
    return out;
  }
  return node;
}

const GROQ_MAX_CHARS = Number(process.env.GROQ_MAX_CHARS) || 24000;      // Groq's free limit is about 8K tokens a minute: never send it a huge prompt
function canUseGroq(request) {
  if (!GROQ_KEY || request.tools || request.parts.some(function (part) { return part.inlineData; })) return false;
  const size = request.parts.reduce(function (n, p) { return n + String(p.text || "").length; }, 0) + String(request.systemText || "").length;
  return size <= GROQ_MAX_CHARS;
}

async function callGroq(request, withReasoning, groqModel) {
  const userText = request.parts.map(function (part) { return part.text || ""; }).join("\n");
  const messages = [];
  if (request.systemText) messages.push({ role: "system", content: request.systemText });
  messages.push({
    role: "user",
    content: request.schema
      ? userText + "\n\nReply with ONLY one JSON object that follows this JSON schema, with no other text:\n" + JSON.stringify(lowerSchema(request.schema))
      : userText
  });

  const body = { model: groqModel, messages: messages, temperature: request.temperature === undefined ? 0.6 : request.temperature, max_completion_tokens: 8000 };
  if (request.schema) body.response_format = { type: "json_object" };
  if (withReasoning && GROQ_REASONING && /gpt-oss/i.test(groqModel)) body.reasoning_effort = GROQ_REASONING;

  let bodyText;
  let httpStatus;
  try {
    const response = await fetch(GROQ_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": "Bearer " + GROQ_KEY },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    httpStatus = response.status;
    bodyText = await response.text();
  } catch (err) {
    throw makeNetworkError(err);
  }

  if (httpStatus < 200 || httpStatus >= 300) {
    const error = new Error("HTTP " + httpStatus);
    error.details = bodyText.slice(0, 800);
    if (httpStatus === 400 && /json_validate_failed|failed to generate json/i.test(bodyText)) {
      error.kind = "badjson";                 // the model wrote broken JSON: just try again
    } else {
      error.status = httpStatus;
    }
    throw error;
  }

  let answerText = "";
  try {
    const data = JSON.parse(bodyText);
    answerText = String((data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || "");
  } catch (err) {
    const error = new Error("Groq sent something that is not JSON");
    error.kind = "badjson";
    throw error;
  }
  answerText = answerText.trim();
  if (!answerText) {
    const error = new Error("Groq returned an empty answer");
    error.kind = "blocked";
    throw error;
  }
  if (!request.schema) return answerText;

  try {
    return JSON.parse(answerText.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, ""));
  } catch (err) {
    const error = new Error("the answer came back cut off or broken");
    error.kind = "badjson";
    throw error;
  }
}

/* ---------------------------------------------------------
   6. RETRIES AND BACKUP MODELS
     "fatal" = our fault (wrong key, bad request): stop.
     "skip"  = this model is not usable now (429 out of free requests, 404 gone): next model.
     "retry" = temporary (503 busy, timeout, network, broken answer): try again after a wait.
   --------------------------------------------------------- */
function classify(error) {
  if (error.status === 400 || error.status === 401 || error.status === 403) return "fatal";
  if (error.status === 404 || error.status === 429) return "skip";
  if (error.status >= 500) return "retry";
  if (error.kind === "timeout" || error.kind === "network" || error.kind === "badjson" || error.kind === "blocked") return "retry";
  return "skip";
}

function describe(error) {
  if (error.status) {
    let googleText = "";
    try { googleText = JSON.parse(error.details).error.message || ""; } catch (e) { googleText = ""; }
    return "HTTP " + error.status + (googleText ? " - " + googleText.slice(0, 110) : "");
  }
  return error.message;
}

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

/* ---------------------------------------------------------
   MODEL HEALTH: remember what just failed, so the next person does not wait through the same failure.
     429 "per day"      -> rest that model for 60 minutes
     429 (per minute)   -> rest 60 seconds
     404 (gone)         -> rest 6 hours
     busy/timeouts twice in a row -> rest 2 minutes
   If EVERYTHING is resting, the rest is ignored and we try anyway (never give up without trying).
   --------------------------------------------------------- */
const cooling = new Map();          // "model" or "groq:model" -> { until, why }
function isCooling(key) {
  const c = cooling.get(key);
  if (!c) return false;
  if (Date.now() >= c.until) { cooling.delete(key); return false; }
  return true;
}
function restModel(key, error, finalAction) {
  let ms = 0, why = "";
  const text = String(error.details || "");
  if (error.status === 429) {
    const daily = /per\s?day|PerDay|requests per day|tokens per day/i.test(text);
    ms = daily ? 60 * 60 * 1000 : 60 * 1000; why = daily ? "daily limit" : "minute limit";
  } else if (error.status === 404) { ms = 6 * 60 * 60 * 1000; why = "model not found"; }
  else if (finalAction === "retry") { ms = 2 * 60 * 1000; why = "busy or slow"; }
  if (ms) { cooling.set(key, { until: Date.now() + ms, why: why }); console.log("[health] " + key + " rests " + Math.round(ms / 1000) + "s (" + why + ")"); }
}
function healthReport() {
  const out = [];
  MODEL_LIST.concat(GROQ_KEY ? GROQ_MODELS.map(function (m) { return "groq:" + m; }) : []).forEach(function (key) {
    const c = cooling.get(key);
    out.push({ model: key, ok: !(c && Date.now() < c.until), restSeconds: c && Date.now() < c.until ? Math.round((c.until - Date.now()) / 1000) : 0, why: c && Date.now() < c.until ? c.why : "" });
  });
  return out;
}

// Which jobs go to Groq FIRST (it is fast and keeps Gemini's free daily limit for big jobs and pictures)?
//   GROQ_FIRST=off (default): Gemini first, Groq last backup.   light: small text jobs go to Groq first.   all: every text job.
const GROQ_FIRST = (process.env.GROQ_FIRST || "off").trim().toLowerCase();
const LIGHT_MAX_CHARS = Number(process.env.LIGHT_MAX_CHARS) || 7000;
// Is this job full of maths or calculations? Groq's free models are weaker at those, so they stay with Gemini.
function looksMathy(request) {
  const text = request.parts.map(function (p) { return String(p.text || ""); }).join(" ").slice(0, 20000);
  const ops = (text.match(/\d\s*[=+\-\u00d7\u00f7*\/^]\s*[\dxyn(]/g) || []).length + (text.match(/\\frac|\\lim|\\int|\\sqrt|\\sum|dy\/dx|d\/dx|\u222b|\u221a/g) || []).length * 3;
  const words = (text.match(/\b(derivative|differentiat\w*|integra\w*|equation|limit|calculate|evaluate|solve|formula|velocity|acceleration|voltage|resistance|molar|moles?|gradient|matrix|vector)\b/gi) || []).length;
  return ops >= 6 || words >= 8;
}
// GROQ_FIRST=off (default): Gemini first for everything.
// GROQ_FIRST=light: only the small jobs tagged prefer:"groq" (quiz, summary cards, questions to the lecturer) go to Groq first, and only when they are NOT maths. Lessons, TMA, method cards, pictures and PDFs always start with Gemini.
// GROQ_FIRST=all: every text job that fits goes to Groq first.
function groqGoesFirst(request) {
  if (!canUseGroq(request) || GROQ_FIRST === "off") return false;
  if (GROQ_FIRST === "all") return true;
  return request.prefer === "groq" && !looksMathy(request);
}

async function tryGemini(request, failures, state, respectRest) {
  const startedAt = state.startedAt;
  geminiLoop:
  for (const model of MODEL_LIST) {
    if (respectRest && isCooling(model)) continue;
    let thinkingOn = Boolean(THINKING_LEVEL);
    let lastAction = "";
    let lastErr = null;

    for (let attempt = 1; attempt <= TRIES_PER_MODEL; attempt++) {
      if (Date.now() - startedAt > TOTAL_MS) break geminiLoop;     // out of time

      try {
        state.tried++;
        console.log("[" + model + "] try " + attempt + "/" + TRIES_PER_MODEL + " ...");
        const result = await callGemini(model, request, thinkingOn);
        cooling.delete(model);
        return { result: result, model: model };
      } catch (error) {
        state.lastError = error; lastErr = error;

        if (error.status === 400 && thinkingOn) {
          console.log("[" + model + "] does not accept the thinking setting, trying without it");
          thinkingOn = false;
          attempt--;
          continue;
        }

        failures.push({ model: model, status: error.status || null, kind: error.kind || null });
        const action = classify(error);
        lastAction = action;
        console.log("[" + model + "] try " + attempt + " failed (" + action + "): " + describe(error));

        if (action === "fatal") { error.failures = failures; throw error; }
        if (action === "skip") break;
        if (error.kind === "timeout") break;           // it already waited a long time: go to the next model, do not wait again

        if (attempt < TRIES_PER_MODEL) {
          await sleep(BACKOFF_MS * Math.pow(2, attempt - 1) * (1 + Math.random() * 0.25));
        }
      }
    }
    if (lastErr) restModel(model, lastErr, lastAction);
  }
  return null;
}

async function tryGroqModels(request, failures, state, respectRest) {
  if (!canUseGroq(request)) return null;
  for (const groqModel of GROQ_MODELS) {
    const key = "groq:" + groqModel;
    if (respectRest && isCooling(key)) continue;
    let withReasoning = true;
    let lastAction = "";
    let lastErr = null;
    for (let attempt = 1; attempt <= TRIES_PER_MODEL; attempt++) {
      try {
        state.tried++;
        console.log("[" + key + "] try " + attempt + "/" + TRIES_PER_MODEL + " ...");
        const result = await callGroq(request, withReasoning, groqModel);
        cooling.delete(key);
        return { result: result, model: key };
      } catch (error) {
        if (error.status === 400 && withReasoning && GROQ_REASONING) {
          console.log("[groq] does not accept the reasoning setting, trying without it");
          withReasoning = false;
          attempt--;
          continue;
        }
        failures.push({ model: key, status: error.status || null, kind: error.kind || null });
        console.log("[" + key + "] try " + attempt + " failed: " + describe(error));
        if (!state.lastError) state.lastError = error;
        lastErr = error;
        const action = classify(error);
        lastAction = action;
        if (action === "fatal" || action === "skip") break;       // this Groq model is not usable now: next one
        if (attempt < TRIES_PER_MODEL) await sleep(BACKOFF_MS * (1 + Math.random() * 0.25));
      }
    }
    if (lastErr) restModel(key, lastErr, lastAction);
  }
  return null;
}

// Gemini and Groq racing: Groq joins when Gemini is slow or has failed. Returns the first good answer, or null.
function hedgedRun(request, failures, state, respectRest) {
  return new Promise(function (resolve, reject) {
    let finished = false, geminiDone = false, groqDone = false, groqStarted = false, geminiError = null, timer = null;
    function win(r) { if (finished) return; finished = true; clearTimeout(timer); resolve(r); }
    function check() {
      if (finished) return;
      if (geminiDone && groqDone) { finished = true; clearTimeout(timer); if (geminiError) return reject(geminiError); resolve(null); }
    }
    function startGroq() {
      if (groqStarted || finished) return;
      groqStarted = true;
      console.log("[hedge] starting Groq alongside Gemini");
      tryGroqModels(request, failures, state, respectRest).then(function (r) { groqDone = true; if (r) win(r); else check(); })
        .catch(function () { groqDone = true; check(); });
    }
    timer = HEDGE_MS > 0 ? setTimeout(startGroq, HEDGE_MS) : null;
    tryGemini(request, failures, state, respectRest).then(function (r) {
      geminiDone = true;
      if (r) return win(r);
      startGroq(); check();
    }).catch(function (e) {
      geminiDone = true; geminiError = e;             // e.g. a rejected key: Groq may still help
      startGroq(); check();
    });
  });
}

async function runWithFallback(request) {
  const failures = [];
  const state = { startedAt: Date.now(), lastError: null, tried: 0 };
  const groqFirst = groqGoesFirst(request);
  let lanes = groqFirst ? [tryGroqModels, tryGemini] : [tryGemini, tryGroqModels];

  // Daily budget guard: economy = Groq first, stop = no Gemini at all today
  const level = budgetLevel();
  if (level === "stop") {
    if (!canUseGroq(request)) { const e = new Error("daily budget reached"); e.kind = "budget"; e.failures = []; throw e; }
    lanes = [tryGroqModels];
  } else if (level === "economy" && canUseGroq(request)) {
    lanes = [tryGroqModels, tryGemini];
  }

  // Pass 1 skips models that are resting. Pass 2 (only if nothing could even be tried) ignores the rest.
  for (const respectRest of [true, false]) {
    // Gemini first and Groq can help: if Gemini is slow (HEDGE_MS) or breaks, Groq works at the same time; first good answer wins
    if (lanes[0] === tryGemini && lanes.length === 2 && canUseGroq(request)) {
      const won = await hedgedRun(request, failures, state, respectRest);
      if (won) return won;
      if (state.tried > 0) break;
      continue;
    }
    for (const lane of lanes) {
      const done = await lane(request, failures, state, respectRest);
      if (done) return done;
    }
    if (state.tried > 0) break;
  }

  const lastError = state.lastError || new Error("No AI model is available right now.");
  lastError.failures = failures;
  throw lastError;
}


/* ---------------------------------------------------------
   7. EXACT-WORDING CHECK
   wordsOnly() turns text into plain lowercase words, so that tiny
   differences that do not matter (capital letters, curly quotes,
   a word split over two lines with a hyphen in a PDF) do not fail
   the check. The ORDER of the WORDS must still match exactly.
   --------------------------------------------------------- */
function wordsOnly(text) {
  return String(text)
    .toLowerCase()
    .replace(/[‘’‛]/g, "'")
    .replace(/-\s*[\r\n]+\s*/g, "")          // "inter-\nface" becomes "interface"
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function quoteIsInSource(quote, sourceWords) {
  const q = wordsOnly(quote);
  if (q.split(" ").length < 3) return false;     // too short to prove anything
  return sourceWords.includes(" " + q + " ");
}


/* ---------------------------------------------------------
   8. CLEAN THE LESSON
   NEVER trust AI output blindly: fix or drop bad data, and remove
   any "exact quote" that is not really in the source text.
   --------------------------------------------------------- */
const ALLOWED_BOARD_TYPES = ["title", "definition", "diagram", "list", "formula", "steps", "working", "table", "note", "code", "drawing"];

/* ---------------------------------------------------------
   SAFE DRAWINGS: the AI writes SVG, but we never pass its code straight to the browser.
   We read it tag by tag and rebuild it from scratch, keeping only drawing shapes and plain
   drawing attributes. Scripts, styles, images, links, event handlers and odd values are dropped.
   --------------------------------------------------------- */
const SVG_TAGS = ["svg", "g", "defs", "marker", "line", "path", "circle", "ellipse", "rect", "polygon", "polyline", "text", "tspan"];
const SVG_SHAPES = ["line", "path", "circle", "ellipse", "rect", "polygon", "polyline"];
const SVG_ATTRS = ["viewBox", "x", "y", "x1", "y1", "x2", "y2", "cx", "cy", "r", "rx", "ry", "width", "height", "d", "points", "fill", "stroke",
  "stroke-width", "stroke-dasharray", "stroke-linecap", "stroke-linejoin", "opacity", "fill-opacity", "stroke-opacity", "transform", "font-size",
  "font-family", "font-weight", "font-style", "text-anchor", "dominant-baseline", "marker-end", "marker-start", "id", "markerWidth", "markerHeight",
  "refX", "refY", "orient", "markerUnits", "dx", "dy"];
const SVG_ATTR_LOOKUP = {};
SVG_ATTRS.forEach(function (a) { SVG_ATTR_LOOKUP[a.toLowerCase()] = a; });

function escapeSvgText(t) {
  return t.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/[<>&"']/g, function (c) { return { "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;" }[c]; });
}

function sanitizeSvg(raw) {
  let src = String(raw || "").trim();
  if (!src || src.length > 14000) return "";
  src = src.replace(/<!--[\s\S]*?-->/g, "").replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, "")
    .replace(/<(script|style|foreignObject|iframe|object|embed|image|use|a|animate|animateTransform|set)\b[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<(script|style|foreignObject|iframe|object|embed|image|use|a|animate|animateTransform|set)\b[^>]*>/gi, "");

  const out = [];
  const stack = [];
  let sawSvg = false;
  let shapes = 0;
  let count = 0;
  const re = /<\s*(\/?)\s*([a-zA-Z][\w:-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)\s*>|([^<]+)/g;
  let m;
  while ((m = re.exec(src))) {
    if (m[5] !== undefined) {                                   // text between tags
      if (stack.length && /^(text|tspan)$/.test(stack[stack.length - 1])) out.push(escapeSvgText(m[5]));
      continue;
    }
    const closing = m[1] === "/";
    const name = m[2].toLowerCase();
    if (SVG_TAGS.indexOf(name) === -1) continue;
    if (!sawSvg && name !== "svg") continue;
    if (closing) {
      if (stack.length && stack[stack.length - 1] === name) { out.push("</" + name + ">"); stack.pop(); }
      continue;
    }
    if (name === "svg" && sawSvg) continue;
    if (++count > 160) return "";

    const attrs = {};
    const attrRe = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let a;
    while ((a = attrRe.exec(m[3]))) {
      const canon = SVG_ATTR_LOOKUP[a[1].toLowerCase()];
      if (!canon) continue;
      const value = String(a[2] !== undefined ? a[2] : a[3]).trim();
      if (value.length > 1500) continue;
      if (/[<>]|javascript:|data:|expression\s*\(|&#|@import/i.test(value)) continue;
      if (/url\s*\(/i.test(value) && !/^url\(#[\w-]+\)$/.test(value)) continue;
      attrs[canon] = value;
    }

    if (name === "svg") {
      sawSvg = true;
      delete attrs.width; delete attrs.height;
      if (!attrs.viewBox || !/^[\d.\s-]+$/.test(attrs.viewBox)) attrs.viewBox = "0 0 400 260";
      attrs.xmlns = "http://www.w3.org/2000/svg";
      attrs.preserveAspectRatio = "xMidYMid meet";
    }
    // Defaults so nothing is invisible on the dark board
    if (name === "text" || name === "tspan") { if (!attrs.fill) attrs.fill = "#f4f1e8"; }
    if (["line", "polyline", "path"].indexOf(name) !== -1 && !attrs.stroke && !attrs.fill) attrs.stroke = "#f4f1e8";
    if (["path", "polygon", "polyline", "rect", "circle", "ellipse"].indexOf(name) !== -1 && !attrs.fill) attrs.fill = "none";
    if (SVG_SHAPES.indexOf(name) !== -1) shapes++;

    const attrText = Object.keys(attrs).map(function (k) { return " " + k + '="' + attrs[k].replace(/"/g, "&quot;") + '"'; }).join("");
    const selfClose = m[4] === "/";
    out.push("<" + name + attrText + (selfClose ? "/>" : ">"));
    if (!selfClose) stack.push(name);
  }
  while (stack.length) out.push("</" + stack.pop() + ">");
  if (!sawSvg || shapes === 0) return "";
  return out.join("");
}

// Safety net: if the AI left LaTeX in the spoken text, turn it into words so the voice never says "backslash frac"
function speakable(text) {
  function words(x) {
    let t = x;
    for (let i = 0; i < 3; i++) t = t.replace(/\\frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, "$1 over $2").replace(/\\sqrt\s*\{([^{}]*)\}/g, "the square root of $1");
    const map = { times: " times ", cdot: " times ", div: " divided by ", pm: " plus or minus ", leq: " less than or equal to ", le: " less than or equal to ",
      geq: " greater than or equal to ", ge: " greater than or equal to ", neq: " not equal to ", approx: " approximately ", rightarrow: " gives ",
      to: " goes to ", pi: " pi ", Delta: " delta ", delta: " delta ", theta: " theta ", alpha: " alpha ", beta: " beta ", lambda: " lambda ", mu: " mu ",
      omega: " omega ", Omega: " ohms ", sum: " the sum of ", infty: " infinity ", degree: " degrees " };
    t = t.replace(/\\([A-Za-z]+)/g, function (m, name) { return map[name] !== undefined ? map[name] : " "; });
    t = t.replace(/\^\{?2\}?/g, " squared").replace(/\^\{?3\}?/g, " cubed").replace(/\^\{([^{}]*)\}/g, " to the power $1").replace(/\^(\w)/g, " to the power $1");
    t = t.replace(/_\{([^{}]*)\}/g, "$1").replace(/_(\w)/g, "$1").replace(/[{}]/g, "");
    t = t.replace(/=/g, " equals ").replace(/\+/g, " plus ").replace(/\s-\s/g, " minus ");
    return t.replace(/\s+/g, " ").trim();
  }
  return String(text || "").replace(/\$\$?([^$]+)\$\$?/g, function (m, inner) { return words(inner); }).replace(/\$/g, "").replace(/\s{2,}/g, " ").trim();
}

// Remove section numbers the AI may have copied from the PDF: "3.3.1 Types", "(a) Speed", "(iv) ...", "2. Item"
function stripNumbering(text, inSpeech) {
  let t = String(text || "").trim();
  t = t.replace(/^\(?(?:\d+(?:\.\d+)+|\d{1,2}[.)]|[a-z][.)]|\([a-z]\)|\((?:[ivx]+|\d+)\)|[ivx]+[.)])\s+/i, "");
  if (inSpeech) t = t.replace(/\b\d+\.\d+(?:\.\d+)+\s*[:.)-]?\s*/g, "");
  return t.trim();
}

function cleanLesson(raw, sourceText) {
  const sourceWords = " " + wordsOnly(sourceText) + " ";
  const segments = [];
  let verified = 0;
  let removed = 0;

  (raw.segments || []).forEach(function (seg) {
    let speech = String(seg.speech || "").trim();
    if (speech === "") return;
    speech = speakable(stripNumbering(speech, true));

    const board = seg.board || {};
    let type = ALLOWED_BOARD_TYPES.includes(board.type) ? board.type : "definition";
    const svg = type === "drawing" ? sanitizeSvg(board.svg) : "";
    if (type === "drawing" && !svg) type = "definition";      // the picture was unusable: show it as a normal definition card
    const subtitle = speakable(stripNumbering(String(seg.subtitle || "").trim() || speech.slice(0, 90), true));
    const quote = "";      // quotes are no longer used: the lecturer teaches, it does not read

    segments.push({
      speech: speech,
      subtitle: subtitle,
      source: seg.source === "document" ? "document" : "added",
      quote: quote,
      board: {
        type: type,
        tag: String(board.tag || "Lesson"),
        heading: stripNumbering(board.heading || ""),
        text: String(board.text || subtitle),
        root: String(board.root || ""),
        children: Array.isArray(board.children) ? board.children.map(String) : [],
        highlight: Number.isInteger(board.highlight) ? board.highlight : -1,
        items: Array.isArray(board.items) ? board.items.map(function (x) { return type === "working" ? String(x).trim() : stripNumbering(x); }) : [],
        svg: svg,
        latex: String(board.latex || "").replace(/^\s*\$+|\$+\s*$/g, "").trim(),
        columns: Array.isArray(board.columns) ? board.columns.map(String) : [],
        rows: Array.isArray(board.rows) ? board.rows.map(String) : []
      }
    });
  });

  if (segments.length === 0) {
    throw new Error("The AI did not produce a usable lesson. Try again.");
  }

  return {
    title: String(raw.title || "Your lesson"),
    segments: segments,
    exactQuotes: { verified: verified, removed: removed }
  };
}


/* ---------------------------------------------------------
   9. THE LESSON CACHE (saved lessons)
   Same text + level + difficulty + approach = same saved lesson,
   so repeating it costs ZERO free Gemini requests.
   Delete a file in server/cache to force a fresh lesson.
   --------------------------------------------------------- */
function cacheKey(parts) {
  return crypto.createHash("sha256").update([PROMPT_VERSION].concat(parts).join("\n---\n")).digest("hex");
}

async function readCache(key) {
  try { return await store.cacheGet(key); } catch (e) { console.error("Could not read the cache:", e.message); return null; }
}

async function writeCache(key, lesson) {
  try { await store.cacheSet(key, lesson); } catch (e) { console.error("Could not save to the cache:", e.message); }
}


/* ---------------------------------------------------------
   10. DOCUMENTS: reading PDFs and images
   --------------------------------------------------------- */

// Text of every page of a PDF (works for PDFs that contain real text)
async function extractPdfPages(buffer) {
  const unpdf = await import("unpdf");
  const pdf = await unpdf.getDocumentProxy(new Uint8Array(buffer));   // must be a plain Uint8Array
  const result = await unpdf.extractText(pdf, { mergePages: false });
  const pages = result.text.map(function (t) {
    return String(t).replace(/\r/g, "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  });
  // some PDFs have no real spaces ("intoobjectcodebeforethe"): split the words again so search and lessons work
  return require("./unglue").ungluePages(pages);
}

// Photos of pages: Gemini reads the pictures and returns the text
async function transcribeImages(images) {
  const parts = [{ text: TRANSCRIBE_PROMPT }];
  images.forEach(function (img) {
    parts.push({ inlineData: { mimeType: img.mimeType, data: img.buffer.toString("base64") } });
  });
  const out = await runWithFallback({ parts: parts, temperature: 0 });
  const text = String(out.result);

  // Split by our "=== PAGE n ===" markers; if they are missing, treat it as one page
  const pieces = text.split(/^=== PAGE \d+ ===\s*$/m).map(function (p) { return p.trim(); }).filter(Boolean);
  return pieces.length ? pieces : [text.trim()];
}

/* ---------------------------------------------------------
   10b. READING THE REAL PDF PAGES (equations, tables, figures)
   Plain text extraction loses equations, tables and pictures. For a topic that looks like it has them,
   we cut out just those pages from the saved PDF, send them to Gemini once, and keep the answer
   (equations in LaTeX, tables as rows, figures described). The answer is saved, so it is only done once per topic.
   If anything fails, the lesson simply uses the normal text.
   --------------------------------------------------------- */
const READ_PAGES = (process.env.READ_PAGES || "on").toLowerCase() !== "off";
const MAX_READ_PAGES = Number(process.env.MAX_READ_PAGES) || 6;

const READ_PAGES_PROMPT = `
These are pages from a university course PDF. Transcribe ONE section of them, exactly as written, in reading order.
- Equations and formulas: write each one in LaTeX between single dollar signs, for example $v = u + at$ or $\\frac{a}{b}$.
- Tables: write each row on its own line with the cells separated by " | ", the header row first.
- Pictures, diagrams, charts and graphs: write one line like [Figure: what it shows, including every label, axis, value and arrow that matters].
- Keep headings and ordinary text as written. Do not summarise, correct, translate or add comments.
- Leave out page numbers, running headers and footers.
`;

// Does this topic text look like it has equations, tables or figures?
function looksVisual(text) {
  const t = String(text || "");
  if (t.length < 200) return false;
  if ((t.match(/\b(?:fig(?:ure)?s?\.?|table|diagram|chart|graph)\s*\d/gi) || []).length >= 1) return true;
  const symbols = (t.match(/[=\u00B1\u00D7\u00F7\u221A\u2211\u222B\u2264\u2265\u2260\u2248\u221E\u03C0\u0394\u03B8\u00B2\u00B3\u00BD]/g) || []).length;
  if (symbols / t.length * 1000 >= 4) return true;
  const lines = t.split("\n").filter(function (l) { return l.trim() !== ""; });
  const tiny = lines.filter(function (l) { return l.trim().length <= 3; }).length;
  return lines.length >= 15 && tiny / lines.length > 0.3;     // broken formula fragments on their own lines
}

async function slicePdfPages(pdfBuffer, fromPage, toPage) {
  let PDFLib;
  try { PDFLib = require("pdf-lib"); } catch (e) { console.log("Page reading is off: run npm install in the server folder (pdf-lib is missing)."); return null; }
  const source = await PDFLib.PDFDocument.load(pdfBuffer, { ignoreEncryption: true });
  const out = await PDFLib.PDFDocument.create();
  const wanted = [];
  for (let p = fromPage; p <= toPage; p++) if (p >= 1 && p <= source.getPageCount()) wanted.push(p - 1);
  if (wanted.length === 0) return null;
  const copied = await out.copyPages(source, wanted);
  copied.forEach(function (page) { out.addPage(page); });
  return Buffer.from(await out.save());
}

// Returns the page-read text of this part of a topic, or null (then the normal text is used)
async function readTopicPages(doc, item, pieceText, sectionTitle) {
  if (!doc.pageStarts) return null;

  const sectionText = doc.text.slice(item.start, item.teachEnd || item.end);
  const at = Math.max(0, sectionText.indexOf(pieceText.slice(0, 80)));
  const startOffset = item.start + at;
  const fromPage = pageOfOffset(doc.pageStarts, startOffset);
  let toPage = pageOfOffset(doc.pageStarts, Math.max(startOffset, startOffset + pieceText.length - 1));
  if (toPage - fromPage + 1 > MAX_READ_PAGES) toPage = fromPage + MAX_READ_PAGES - 1;

  const startsWith = pieceText.slice(0, 120).replace(/\s+/g, " ");
  const endsWith = pieceText.slice(-120).replace(/\s+/g, " ");
  const key = cacheKey(["pages", doc.id, fromPage, toPage, startsWith, endsWith]);
  const saved = await readCache(key);
  if (saved && saved.text) return saved.text;

  const pdfBuffer = await store.pdfGet(doc.id);       // the saved original PDF (none for old uploads)
  if (!pdfBuffer) return null;
  const pdf = await slicePdfPages(pdfBuffer, fromPage, toPage);
  if (!pdf) return null;

  const prompt = READ_PAGES_PROMPT +
    '\nTranscribe only the section "' + sectionTitle + '". It starts with the text: "' + startsWith + '" and it ends with the text: "' + endsWith + '". ' +
    "Skip anything on these pages before the start or after the end of that section.";
  const out = await runWithFallback({
    parts: [{ text: prompt }, { inlineData: { mimeType: "application/pdf", data: pdf.toString("base64") } }],
    temperature: 0
  });
  const text = String(out.result || "").trim();
  // Safety: a very short answer means the reading went wrong, so keep the normal text instead
  if (text.length < pieceText.length * 0.4) return null;
  await writeCache(key, { text: text });
  console.log("Read pages " + fromPage + " to " + toPage + " of " + doc.name + " with " + out.model + " (" + text.length + " characters).");
  return text;
}

// Split long text into pieces of at most `limit` characters, breaking at line ends
function splitSection(text, limit) {
  const max = limit || SECTION_CHAR_LIMIT;
  if (text.length <= max) return [text];
  const pieces = [];
  let current = "";
  text.split("\n").forEach(function (line) {
    while (line.length > max) {               // one enormous line: cut it
      if (current) { pieces.push(current); current = ""; }
      pieces.push(line.slice(0, max));
      line = line.slice(max);
    }
    if ((current + "\n" + line).length > max && current) {
      pieces.push(current);
      current = line;
    } else {
      current = current ? current + "\n" + line : line;
    }
  });
  if (current.trim()) pieces.push(current);
  return pieces;
}


/* ---------------------------------------------------------
   11. THE CONTENTS OUTLINE
   Step A (free, no Gemini): find lines that LOOK like headings.
   Step B (one Gemini request): pick the real headings and give
           them levels. Only a few thousand characters are sent.
   Step C (free): cut the document text at those headings.
   --------------------------------------------------------- */
const NUMBER_WORDS = "one|two|three|four|five|six|seven|eight|nine|ten";

function looksLikeHeading(line) {
  const t = line.trim();
  if (t.length < 3 || t.length > 110) return false;
  const wordCount = t.split(/\s+/).length;

  // "MODULE 1", "Unit 3", "Chapter two" ...
  if (new RegExp("^(module|unit|chapter|lesson|topic|part|section)\\s+(\\d+|[ivx]+|" + NUMBER_WORDS + ")\\b", "i").test(t)) return true;

  // "1.0 Introduction", "3.2 Types of problems"
  if (/^\d{1,2}(\.\d{1,2}){0,3}\.?\s+[A-Za-z]/.test(t) && !/[.;,]$/.test(t) && wordCount <= 14) return true;

  // ALL CAPS short line
  const letters = t.replace(/[^A-Za-z]/g, "");
  if (letters.length >= 4 && letters === letters.toUpperCase() && wordCount <= 12 && !/[.;]$/.test(t)) return true;

  return false;
}

// Joins page texts into one text and remembers where each page starts
function joinPages(pages) {
  let text = "";
  const pageStarts = [];
  pages.forEach(function (p) {
    pageStarts.push(text.length);
    text += p + "\n\n";
  });
  return { text: text, pageStarts: pageStarts };
}

function pageOfOffset(pageStarts, offset) {
  let page = 1;
  for (let i = 0; i < pageStarts.length; i++) {
    if (pageStarts[i] <= offset) page = i + 1; else break;
  }
  return page;
}

function findHeadingCandidates(text, pageStarts) {
  const lines = [];
  let offset = 0;
  text.split("\n").forEach(function (raw) {
    lines.push({ offset: offset, line: raw.trim() });
    offset += raw.length + 1;
  });

  // Contents pages: lines like "Unit 2 Basic Concepts ............ 9" (dots, then a page number).
  // Where several of them sit close together, that whole stretch is a contents page, not real headings.
  const tocLine = /([.\u2026]{3,}|(\.\s){4,})\s*\d{1,3}\s*$/;
  const tocHits = [0];
  lines.forEach(function (l, i) { tocHits.push(tocHits[i] + (tocLine.test(l.line) ? 1 : 0)); });
  function inContents(i) {
    // only the contents lines themselves (plus a title that wraps onto the next line), and only where several sit together
    if (!tocLine.test(lines[i].line) && !(i + 1 < lines.length && tocLine.test(lines[i + 1].line))) return false;
    const from = Math.max(0, i - 30);
    const to = Math.min(lines.length, i + 31);
    return tocHits[to] - tocHits[from] >= 4;
  }
  lines.forEach(function (l, i) { l.toc = inContents(i); });

  // A bare "MODULE 1" / "UNIT 2" line that repeats many times is a running page header, not a heading
  const bareCount = {};
  lines.forEach(function (l) {
    if (/^(module|unit)\s+\d+\s*$/i.test(l.line)) {
      const k = l.line.toLowerCase();
      bareCount[k] = (bareCount[k] || 0) + 1;
    }
  });

  // Lines that appear on many different pages are running headers/footers: ignore them
  pageStarts = pageStarts && pageStarts.length ? pageStarts : [0];
  const pageCount = pageStarts.length;
  const pagesPerLine = {};
  lines.forEach(function (l) {
    if (!l.line) return;
    const key = l.line.toLowerCase().replace(/\d+/g, "#");
    if (!pagesPerLine[key]) pagesPerLine[key] = new Set();
    pagesPerLine[key].add(pageOfOffset(pageStarts, l.offset));
  });
  const repeatLimit = Math.max(4, Math.ceil(pageCount * 0.4));

  let candidates = [];
  lines.forEach(function (l) {
    if (!l.line || l.toc || !looksLikeHeading(l.line)) return;
    if (bareCount[l.line.toLowerCase()] >= 3) return;
    const key = l.line.toLowerCase().replace(/\d+/g, "#");
    if (pagesPerLine[key] && pagesPerLine[key].size >= repeatLimit) return;
    candidates.push({ offset: l.offset, line: l.line, page: pageOfOffset(pageStarts, l.offset) });
  });

  // Do not send hundreds of lines: keep the strongest kinds first if there are too many
  if (candidates.length > 800) {
    const strong = candidates.filter(function (c) { return /^(module|unit|chapter|lesson|part|section|\d)/i.test(c.line); });
    candidates = strong.slice(0, 800);
  }
  candidates.forEach(function (c, i) { c.id = i + 1; });
  return candidates;
}

/* ---------------------------------------------------------
   KINDS OF HEADINGS
   Structural (shown in the list):  module > unit > topic
   Special (never shown in the list, but used while teaching):
     intro       -> becomes the 2-3 opening lines of a lesson
     outcomes    -> shown as the goals, and decides what the quiz covers
     summary     -> becomes the recap at the end of a lesson
     exercise    -> self-assessment questions and solutions: source material for quizzes
     references  -> ignored
   "merge" = a detail (formula, worked example, sub-sub-heading): folded into the topic above.
   --------------------------------------------------------- */
const KIND_LEVEL = { module: 1, unit: 2, topic: 3 };

function isStructural(item) { return KIND_LEVEL[item.kind] !== undefined; }

function stripNumbering(line) {
  return line.replace(/^\s*\d+(\.\d+)*\.?\s+/, "").trim();
}

// Decides by the WORDS of a heading (no AI needed). Returns a special kind, "merge", or null.
function kindByRules(line) {
  const t = line.trim();
  // "Unit 3 ..." and "Module 2 ..." are always real structure
  if (new RegExp("^(module|unit|chapter)\\s+(\\d+|[ivx]+|" + NUMBER_WORDS + ")\\b", "i").test(t)) return null;
  const s = stripNumbering(t);

  if (/^(references?|further readings?|set textbooks?|web resources|bibliography|suggested reading|recommended reading)\b/i.test(s)) return "references";
  if (/(self[-\s]?assessment|tutor[-\s]?marked|assessment exercise|\bexercises?\b|\bassignments?\b|practice questions?|review questions?)/i.test(s)) return "exercise";
  if (/^(solutions?|answers?|model answers?)\b/i.test(s)) return "exercise";
  if (/^(intended\s+|learning\s+|unit\s+)?(learning\s+)?(outcomes?|objectives?)\b/i.test(s)) return "outcomes";
  if (/^(summary|conclusion|let us sum up|recap|chapter summary|unit summary)\b/i.test(s)) return "summary";
  if (/^(introduction|overview|preamble|preface)$/i.test(s)) return "intro";
  // formulas ("C = C1 + C2") and worked examples
  if (t.includes("=") || /^(worked\s+|solved\s+)?(example|illustration|formula|equation|proof|theorem|remark|note)\b/i.test(s)) return "merge";
  return null;
}

// Used if Gemini is too busy: guess the kind from the words in the heading
function guessKind(line) {
  if (/^(module|part)\b/i.test(line)) return "module";
  if (/^(unit|chapter|lesson)\b/i.test(line)) return "unit";
  if (/^\d{1,2}\.\d{1,2}\.\d/.test(line)) return "merge";                 // 1.2.3 = a detail
  if (/^\d{1,2}\.\d{1,2}\b/.test(line)) return "topic";                   // 1.2 = a main topic
  const letters = line.replace(/[^A-Za-z]/g, "");
  if (letters.length >= 4 && letters === letters.toUpperCase()) return "merge";   // other ALL CAPS lines
  return "topic";
}

function normKey(title) { return String(title).toLowerCase().replace(/[^a-z0-9]/g, ""); }

// If there are no headings at all, cut the text into equal parts (each becomes a topic)
function chunkOutline(text, pageStarts) {
  const pieces = splitSection(text.trim(), 8000);
  let offset = 0;
  const items = [];
  pieces.forEach(function (piece, i) {
    const at = Math.max(0, text.indexOf(piece.slice(0, 60), offset));
    offset = at;
    const firstLine = piece.split("\n").find(function (l) { return l.trim(); }) || "";
    items.push({
      offset: at,
      title: "Part " + (i + 1) + ": " + firstLine.trim().slice(0, 50),
      kind: "topic",
      page: pageOfOffset(pageStarts, at)
    });
  });
  return items;
}

/* ---------------------------------------------------------
   RULE-BASED OUTLINE (no AI): for NOUN-style course materials
     MODULE 1 ...  >  UNIT 1 ...  >  1.0 Introduction, 2.0 Objectives,
     3.0 Main Content (3.1, 3.2 ... = the topics), 4.0 Conclusion, 5.0 Summary,
     6.0 Tutor-Marked Assignment, 7.0 References.
   Plain rules read this layout exactly, so no module or topic can go missing.
   Returns the finished items, or null when the document does not look like this.
   --------------------------------------------------------- */
const MODULE_RE = new RegExp("^module\\s+(\\d+|[ivx]+|" + NUMBER_WORDS + ")\\b", "i");
const UNIT_RE = new RegExp("^unit\\s+(\\d+|[ivx]+|" + NUMBER_WORDS + ")\\b", "i");

const ACRONYMS = ["cpu", "ram", "rom", "ict", "vdu", "dc", "ac", "lan", "wan", "os", "pc", "cd", "dvd", "usb", "url", "html", "alu", "bios", "gui", "gsm", "ip", "it", "ai"];

// "BASIC CONCEPTS" -> "Basic Concepts" (only when the whole line is in capitals)
function tidyTitle(title) {
  let t = title.replace(/\s+/g, " ").trim();
  // some PDFs lose the spaces between words: "ProgrammingConcepts", "Proofof Divide"
  t = t.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/([a-z]{2,})(of|and|the)(?=[A-Z])/g, "$1 $2 ").replace(/\s+/g, " ").trim();
  const letters = t.replace(/[^A-Za-z]/g, "");
  if (letters.length >= 4 && letters === letters.toUpperCase()) {
    const small = ["of", "and", "the", "in", "to", "for", "a", "an", "on", "or", "with", "at", "by"];
    t = t.toLowerCase().split(" ").map(function (w, i, arr) {
      if (i > 0 && small.includes(w) && !/\d$/.test(arr[i - 1])) return w;      // "Unit 2 A Historical": keep the capital after a number
      if (/^(i{1,3}|iv|vi{0,3}|ix|x)$/.test(w) || ACRONYMS.includes(w)) return w.toUpperCase();   // "ii", "dc", "cpu"
      return w.replace(/^([^a-z]*)([a-z])/, function (m, a, b) { return a + b.toUpperCase(); });
    }).join(" ");
  }
  return t.slice(0, 90);
}


/* ---------------------------------------------------------
   UNIT-FIRST OUTLINE (no AI) - works for every NOUN layout we have seen
   The old reader trusted every "Module 3 ..." or "Unit 2 ..." line. Real PDFs differ:
     - a module page lists its units, and the course guide also mentions "Module 3 provides ..."
     - some PDFs have no modules, or print "MODULE ONE" at the top of every page
     - unit headings may be on one line, or "UNIT 1" with the title on the next line
     - topics are numbered 3.1, 3.2 in most units, but 1.3, 2.4 or 4.5 in others
   So this reader works in this order:
     1. real UNIT headings (a unit heading is followed by a lot of text; a list entry is not),
     2. modules = where the unit numbers start again at 1 (named from a nearby "Module N: title" line),
     3. topics inside each unit = numbered lines with the unit's own number (3.x, or 1.x ...), in order.
   --------------------------------------------------------- */
const WORD_NUMS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const HEAD_RE = new RegExp("^(unit|module)\\s*(\\d+|[ivx]+|" + NUMBER_WORDS + ")\\b[\\s:.\\-\\u2013\\u2014]*(.*)$", "i");
const TOC_LINE = /(\.{3,}|…+|(\.\s){4,})\s*\d{0,3}\s*$/;

function headNumber(word) {
  const w = word.toLowerCase();
  if (/^\d+$/.test(w)) return parseInt(w, 10);
  if (WORD_NUMS[w]) return WORD_NUMS[w];
  const roman = { i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10 };
  return roman[w] || 0;
}

// Is this the end of a heading that wraps onto another line? (ALL CAPS and short)
function isCapsLine(l) {
  const letters = l.replace(/[^A-Za-z]/g, "");
  return letters.length >= 3 && letters === letters.toUpperCase() && l.length <= 70;
}

// "Unit 4 Flowcharting Techniques" / "UNIT 1" + next line title / "Module 3: Sorting" -> {kind, num, title} or null
let RUNNING = {};            // lines that repeat on many pages (set by unitFirstOutline)
function parseGroupHeading(lines, i) {
  const line = lines[i].line.replace(/^((?:unit|module)\s*\d+)[Oo]\b/i, "$10");      // "UNIT 2O" is a typo for 20
  const m = line.match(HEAD_RE);
  if (!m) return null;
  const kind = m[1].toLowerCase();
  const num = headNumber(m[2]);
  if (!num) return null;
  let title = m[3].replace(/[\s:.\-–—]+$/g, "").replace(/^[\s:.\-–—]+/, "").trim();

  // sentences from the course guide or the text ("Module 3 provides ...", "Unit 1 Module 2, you were introduced ...")
  const words = title ? title.split(/\s+/).length : 0;
  if (words > 12) return null;
  if (/\b(you|we|this|these|those|will|were|was|provides?|introduces?|discuss(es)?|covers?|concludes?|deals?|describes?)\b/i.test(title)) return null;
  if (title.includes(",") && words > 5 && !looksLikeTitle(title)) return null;
  if (/^[a-z]/.test(title)) return null;               // a real title starts with a capital: "Unit 4 ... once again. Summarise ..." is a sentence
  if (TOC_LINE.test(line)) return null;

  // the title is on the next line(s): "UNIT 1" / "ELECTRIC CHARGE, FORCE AND FIELD"
  let used = 0;
  if (!title) {
    for (let k = i + 1; k < Math.min(lines.length, i + 4); k++) {
      const next = lines[k].line;
      if (!next) continue;
      if (RUNNING[next.toLowerCase()]) continue;                  // a page header such as "PHY 121 ELECTRICITY, MAGNETISM ..."
      const cleaned = next.replace(/[\s:.]+$/g, "");
      const okTitle = next.length <= 90 && !TOC_LINE.test(next) && !HEAD_RE.test(next) && /^[A-Z]/.test(next) &&
        !/^(table of )?contents$/i.test(next) && looksLikeTitle(cleaned) && !/[;,]$/.test(cleaned);
      if (okTitle) { title = cleaned; used = k - i; }
      break;
    }
    if (!title && kind === "module") return null;                // a bare "MODULE TWO" (a page header) is not a heading
  }
  // a title in capitals that wraps onto a second line: "WRITING PARAGRAPHS: TOPIC SENTENCE" / "AND COHERENCE"
  if (title && isCapsLine(title)) {
    for (let k = i + 1 + used; k < Math.min(lines.length, i + 3 + used); k++) {
      const next = lines[k].line;
      if (!next) continue;
      if (isCapsLine(next) && !HEAD_RE.test(next) && !/^\d/.test(next) && !/^(table of )?contents$/i.test(next) && !TOC_LINE.test(next)) title += " " + next.replace(/[\s:.]+$/g, "");
      break;
    }
  }
  return { kind: kind, num: num, title: title.slice(0, 100) };
}

// "Introduction toSorting andDivide-and-Conquer" and "INTRODUCTIONTOSORTINGANDDIVIDE AND-CONQUERALGORITHMS" are the same title
function sameTitle(a, b) {
  const x = normKey(a), y = normKey(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const n = Math.min(x.length, y.length);
  return n >= 12 && (x.startsWith(y.slice(0, n)) || y.startsWith(x.slice(0, n)));
}

// Title-like: in capitals, or most words start with a capital (a body sentence does not)
function looksLikeTitle(t) {
  if (isCapsLine(t)) return true;
  const words = t.split(/\s+/).filter(function (w) { return w.length > 3; });
  if (words.length === 0) return true;
  const caps = words.filter(function (w) { return /^[A-Z]/.test(w); }).length;
  return caps / words.length >= 0.6;
}

// Some PDFs lose the spaces between words ("BASICDATATYPES", "Levelsof Programming"). The document's own sentences
// tell us which words exist, so a glued word is split only when every piece is a word the text really uses.
function buildVocab(text) {
  const vocab = {};
  text.split("\n").forEach(function (line) {
    if (line.length < 45) return;                      // sentences only: titles are the broken ones
    (line.toLowerCase().match(/[a-z]+/g) || []).forEach(function (w) { vocab[w] = (vocab[w] || 0) + 1; });
  });
  return vocab;
}

function splitGlued(token, vocab) {
  const low = token.toLowerCase();
  if (low.length < 8 || vocab[low]) return null;
  const n = low.length;
  const best = new Array(n + 1).fill(null);
  best[0] = [];
  for (let end = 1; end <= n; end++) {
    for (let start = Math.max(0, end - 14); start < end; start++) {
      if (!best[start]) continue;
      const piece = low.slice(start, end);
      const ok = (piece.length >= 2 && vocab[piece] >= 2) || piece === "a";
      if (!ok) continue;
      const candidate = best[start].concat([end - start]);
      if (!best[end] || candidate.length < best[end].length) best[end] = candidate;
    }
  }
  if (!best[n] || best[n].length < 2 || best[n].length > 5) return null;
  const out = [];
  let at = 0;
  best[n].forEach(function (len) { out.push(token.slice(at, at + len)); at += len; });
  return out.join(" ");
}

function fixGlued(title, vocab) {
  return title.split(/(\s+)/).map(function (tok) {
    const clean = tok.replace(/[^A-Za-z]/g, "");
    if (clean.length < 8 || clean !== tok) return tok;
    return splitGlued(tok, vocab) || tok;
  }).join("");
}

function unitFirstOutline(text, pageStarts) {
  const candidates = findHeadingCandidates(text, pageStarts);
  const lines = candidates.map(function (c) { return { offset: c.offset, line: c.line, page: c.page }; });

  // every line of the text (a title can wrap onto a line that does not look like a heading by itself)
  const allLines = [];
  const lineAt = {};
  let pos = 0;
  text.split("\n").forEach(function (raw) {
    lineAt[pos] = allLines.length;
    allLines.push({ offset: pos, line: raw.trim() });
    pos += raw.length + 1;
  });

  // lines that repeat many times are page headers/footers, never titles
  const freq = {};
  allLines.forEach(function (l) { if (l.line) { const k = l.line.toLowerCase(); freq[k] = (freq[k] || 0) + 1; } });
  RUNNING = {};
  Object.keys(freq).forEach(function (k) { if (freq[k] >= 4 && k.length > 8) RUNNING[k] = true; });

  // ---- 1. unit and module headings
  const heads = [];
  lines.forEach(function (l) {
    const idx = lineAt[l.offset];
    if (idx === undefined) return;
    const h = parseGroupHeading(allLines, idx);
    if (h) heads.push({ offset: l.offset, page: l.page, kind: h.kind, num: h.num, title: h.title, lineLength: l.line.length });
  });
  heads.forEach(function (h, i) {
    h.own = (i + 1 < heads.length ? heads[i + 1].offset : text.length) - h.offset;
  });

  // a real unit heading has plenty of text under it; a list entry on a module page does not
  const units = [];
  heads.filter(function (h) { return h.kind === "unit" && h.own >= 400; }).forEach(function (h) {
    const last = units[units.length - 1];
    // the same unit printed again (a running page header) - unless it is a differently named unit with a repeated number
    // (a typo in some PDFs: "Unit 2" twice in a row)
    if (last && last.num === h.num && (normKey(last.title) === normKey(h.title) || !h.title || !looksLikeTitle(h.title))) return;
    units.push(h);
  });
  // the first real unit is "Unit 1": anything before it is a stray line from the course guide
  const firstOne = units.findIndex(function (u) { return u.num === 1; });
  if (firstOne > 0) units.splice(0, firstOne);
  if (units.length < 2) return null;

  // a long "MODULE 8: Volume of solids ..." heading with no units under it is really a unit of its own (sloppy PDFs)
  if (units.length) {
    const titles = units.map(function (u) { return normKey(u.title); });
    heads.filter(function (h) {
      return h.kind === "module" && h.own >= 1500 && h.offset > units[0].offset && titles.indexOf(normKey(h.title)) < 0 &&
        !heads.some(function (o) { return o.kind === "unit" && o.offset > h.offset && o.offset < h.offset + 900; }) &&
        !units.some(function (u) { return Math.abs(u.offset - h.offset) < 900; });
    }).forEach(function (h) {
      const prev = units.filter(function (u) { return u.offset < h.offset; }).pop();
      if (!prev) return;
      units.push({ offset: h.offset, page: h.page, kind: "unit", num: prev.num + 1, title: h.title, own: h.own });
    });
    units.sort(function (a, b) { return a.offset - b.offset; });
  }


  // a list entry for the same unit often has the better spelling ("Introduction toProgramming" vs "INTRODUCTIONTOPROGRAMMING")
  units.forEach(function (u) {
    const listed = heads.find(function (h) {
      return h.kind === "unit" && h.num === u.num && h.own < 400 && h.offset < u.offset && sameTitle(h.title, u.title) && h.title !== u.title;
    });
    if (listed && /[a-z]/.test(listed.title)) u.title = listed.title;
  });
  units.forEach(function (u) {
    if (u.title) return;
    // a unit whose title is not printed above it (page header only): use the contents list entry with the same number
    const listed = heads.filter(function (h) { return h.kind === "unit" && h.num === u.num && h.title && h.offset < u.offset && units.indexOf(h) < 0; }).pop();
    if (listed) u.title = listed.title;
  });
  units.forEach(function (u) { u.title = u.title.replace(/\s+contents$/i, "").replace(/[.\u2026]+\s*\d*$/, ""); });

  // ---- 2. modules = the unit numbers start again
  const groups = [];
  units.forEach(function (u, i) {
    if (i > 0 && u.num === units[i - 1].num && u.num > 1) u.num = units[i - 1].num + 1;     // "Unit 2" printed twice: the second is really the next unit
    if (i === 0 || u.num <= units[i - 1].num) groups.push([]);
    groups[groups.length - 1].push(u);
  });
  const vocab = buildVocab(text);
  const raw = [];
  if (groups.length >= 2) {
    groups.forEach(function (g, gi) {
      const first = g[0];
      const before = first.offset - 900;
      const named = heads.filter(function (h) {
        return h.kind === "module" && h.num === gi + 1 && h.offset >= before && h.offset < first.offset && h.title;
      }).pop();
      raw.push({
        offset: named ? named.offset : Math.max(0, first.offset - 1),
        title: tidyTitle("Module " + (gi + 1) + (named ? ": " + fixGlued(named.title, vocab) : "")),
        kind: "module", page: named ? named.page : first.page
      });
    });
  }
  units.forEach(function (u) {
    raw.push({ offset: u.offset, title: tidyTitle("Unit " + u.num + (u.title ? ": " + fixGlued(u.title, vocab) : "")), kind: "unit", page: u.page });
  });

  // ---- 3. topics and special sections inside each unit
  units.forEach(function (u, ui) {
    const end = ui + 1 < units.length ? units[ui + 1].offset : text.length;
    const inside = lines.filter(function (l) { return l.offset > u.offset && l.offset < end; });
    inside.forEach(function (l, i) { l.own = (i + 1 < inside.length ? inside[i + 1].offset : end) - l.offset; });

    const numbered = [];
    inside.forEach(function (l) {
      const m = l.line.match(/^(\d{1,2})\.(\d{1,2})\.?\s+(.*)$/);
      if (!m || /^\d/.test(m[3])) return;                              // "3.0 x 10 -3m", or a deeper 3.1.2
      const title = m[3].trim();
      const kind = kindByRules(l.line);
      if (kind) return;                                               // introduction, objectives, summary ... (handled below)
      const k = parseInt(m[2], 10);
      const words = title.split(/\s+/).length;
      if (k < 1 || words > 12 || !/^[A-Za-z]/.test(title) || title.includes("=")) return;
      if (/^(x|may|will|is|are|can|has|have|the following|shown|given|as shown)\b/i.test(title)) return;
      if (/[.,;]$/.test(title) && words > 6) return;
      if (TOC_LINE.test(l.line)) return;
      numbered.push({ major: parseInt(m[1], 10), k: k, title: title, offset: l.offset, page: l.page, own: l.own });
    });

    // the unit's own number: the most common one (3.x in most NOUN units, 1.x or 4.x in others)
    const counts = {};
    numbered.forEach(function (n) { counts[n.major] = (counts[n.major] || 0) + 1; });
    let major = null;
    Object.keys(counts).forEach(function (key) {
      if (major === null || counts[key] > counts[major] || (counts[key] === counts[major] && Number(key) === 3)) major = key;
    });
    const mine = numbered.filter(function (n) { return String(n.major) === String(major); });

    // the same number appears in the unit's contents list and again where it is taught: keep the one with the text
    const best = {};
    mine.forEach(function (n) { if (!best[n.k] || n.own > best[n.k].own) best[n.k] = n; });
    let lastK = 0;
    Object.keys(best).map(function (k) { return best[k]; })
      .sort(function (a, b) { return a.offset - b.offset; })
      .forEach(function (n) {
        if (n.k <= lastK || n.k > lastK + 4 || (lastK === 0 && n.k > 5)) return;
        lastK = n.k;
        raw.push({ offset: n.offset, title: tidyTitle(fixGlued(n.title, vocab)), kind: "topic", page: n.page });
      });

    // introduction / objectives / summary / exercises / references: used while teaching, never listed
    inside.forEach(function (l) {
      const kind = kindByRules(l.line);
      if (kind && kind !== "merge" && !TOC_LINE.test(l.line)) raw.push({ offset: l.offset, title: l.line.slice(0, 90), kind: kind, page: l.page });
    });
  });

  const items = buildItems(raw, text);
  const structural = items.filter(isStructural);
  return structural.length >= 3 ? items : null;
}

function ruleBasedOutline(text, pageStarts) {
  const candidates = findHeadingCandidates(text, pageStarts);
  let groups = 0, numbered = 0;
  candidates.forEach(function (c) {
    if (MODULE_RE.test(c.line) || UNIT_RE.test(c.line)) groups++;
    else if (/^\d{1,2}\.[1-9]\d?\s/.test(c.line)) numbered++;
  });
  if (groups < 2 || numbered < 2) return null;

  const raw = [];
  candidates.forEach(function (c) {
    let title = c.line;
    let kind = null;
    const byWords = kindByRules(title);

    // Course-guide lines such as "Module 5 Unit 4: This unit concludes the discussions on ..." describe a unit, they are not headings
    if ((MODULE_RE.test(title) || UNIT_RE.test(title)) &&
        (/^module\s+\S+\s+unit\s+\S+/i.test(title) || /\b(this|these)\s+(unit|module|course)\b/i.test(title))) return;

    if (MODULE_RE.test(title)) kind = "module";
    else if (UNIT_RE.test(title)) kind = "unit";
    else if (byWords === "merge") return;
    else if (byWords) kind = byWords;                       // introduction, objectives, summary ...
    else {
      const m = title.match(/^(\d{1,2})\.(\d{1,2})(\.\d+)?\.?\s+(.*)$/);
      if (!m || m[3]) return;                              // not numbered like 3.1, or a deeper 3.1.2 detail
      if (m[2] === "0" && /^main\s+content/i.test(m[4])) return;   // "3.0 MAIN CONTENT" is only a label
      kind = "topic";
    }

    // "UNIT 1" with the name on the next line: join them
    if ((kind === "module" || kind === "unit") && title.length <= 12) {
      const after = text.slice(c.offset + c.line.length).split("\n").map(function (l) { return l.trim(); }).filter(Boolean)[0] || "";
      if (after && after.length <= 80 && !MODULE_RE.test(after) && !UNIT_RE.test(after) && !/^\d/.test(after)) title = title + " " + after;
    }
    raw.push({ offset: c.offset, title: tidyTitle(title), kind: kind, page: c.page });
  });

  const items = buildItems(raw, text);
  return items.some(isStructural) ? items : null;
}

async function buildOutline(text, pageStarts, docName) {
  // First choice: read the units, then the modules and topics around them (fast, free, no AI)
  const unitFirst = unitFirstOutline(text, pageStarts);
  if (unitFirst) {
    console.log("Outline built by rules (unit-first).");
    return { items: unitFirst, courseTitle: "", source: "rules (unit-first)" };
  }

  // Second choice: the older reader for the plain NOUN layout
  const byRules = ruleBasedOutline(text, pageStarts);
  if (byRules && byRules.filter(isStructural).length >= 3) {
    console.log("Outline built by rules (module / unit / numbered topics).");
    return { items: byRules, courseTitle: "", source: "rules (module / unit / numbered topics)" };
  }

  const candidates = findHeadingCandidates(text, pageStarts);
  console.log("Heading candidates found: " + candidates.length);

  if (candidates.length < 2) {
    return { items: buildItems(chunkOutline(text, pageStarts), text), courseTitle: "", source: "equal parts (no headings found)" };
  }

  // Step 1 (free): sort out the "special" headings and the details by their words
  const forced = [];       // special headings: kept with their kind, never shown in the list
  const toJudge = [];      // the rest: module / unit / topic ?
  candidates.forEach(function (c) {
    const rule = kindByRules(c.line);
    if (rule === "merge") return;                               // folded into the topic above
    if (rule) forced.push({ offset: c.offset, title: c.line.slice(0, 90), kind: rule, page: c.page });
    else toJudge.push(c);
  });

  // Step 2: ask Gemini which of the rest are modules, units, topics
  let structural = null;
  let courseTitle = "";
  let source = "AI";
  try {
    if (toJudge.length >= 2) {
      const listing = toJudge.map(function (c) { return c.id + " | " + c.page + " | " + c.line; }).join("\n");
      const out = await runWithFallback({
        systemText: OUTLINE_PROMPT,
        parts: [{ text: "Document: " + docName + "\n\nCandidate lines:\n" + listing }],
        schema: OUTLINE_SCHEMA,
        temperature: 0
      });
      const byId = {};
      toJudge.forEach(function (c) { byId[c.id] = c; });
      const picked = [];
      let lastOffset = -1;
      (out.result.items || []).forEach(function (item) {
        const c = byId[item.id];
        if (!c || c.offset <= lastOffset) return;               // unknown id or out of order: skip
        lastOffset = c.offset;
        if (item.kind === "merge") return;
        const kind = KIND_LEVEL[item.kind] ? item.kind : "topic";
        picked.push({ offset: c.offset, title: String(item.title || c.line).trim().slice(0, 90), kind: kind, page: c.page });
      });
      if (picked.length >= 2) {
        structural = picked;
        courseTitle = String(out.result.courseTitle || "").trim();
      } else {
        console.log("AI outline was too small, using the automatic one.");
      }
    }
  } catch (error) {
    console.error("Outline from Gemini failed (" + describe(error) + "). Using the automatic outline.");
  }

  if (!structural) {
    source = "automatic (guessed from the headings)";
    structural = [];
    toJudge.forEach(function (c) {
      const kind = guessKind(c.line);
      if (kind !== "merge") structural.push({ offset: c.offset, title: c.line.slice(0, 90), kind: kind, page: c.page });
    });
  }

  const items = buildItems(structural.concat(forced), text);
  if (items.length === 0) {
    return { items: buildItems(chunkOutline(text, pageStarts), text), courseTitle: "", source: "equal parts (no headings found)" };
  }
  return { items: items, courseTitle: courseTitle, source: source };
}

// Turns raw headings [{offset, title, kind, page}] into final items with text ranges.
//  1. removes headings that only repeat a contents page,
//  2. folds tiny topics into the topic before them,
//  3. gives every module/unit/topic its level, and cuts the text.
function buildItems(raw, text) {
  const seen = new Set();
  let items = raw.slice().sort(function (a, b) { return a.offset - b.offset; })
    .filter(function (i) { if (seen.has(i.offset)) return false; seen.add(i.offset); return true; });

  function ownLength(list, idx) {
    const end = idx + 1 < list.length ? list[idx + 1].offset : text.length;
    return text.slice(list[idx].offset, end).trim().length;
  }

  // 1. A contents page lists headings with almost no text under them. If the same heading
  //    appears again later, the early one is the contents-page copy: drop it.
  // "Unit 2 Historical Overview" in a list and "UNIT 2 A HISTORICAL OVERVIEW" later are the same unit
  function groupKey(item) {
    const m = String(item.title).match(/^(module|unit)\s+(\d+|[ivx]+)\b/i);
    return m && item.kind === m[1].toLowerCase() ? m[1].toLowerCase() + m[2].toLowerCase() : null;
  }
  const before = items;
  items = before.filter(function (item, idx) {
    if (ownLength(before, idx) >= 150) return true;
    const key = normKey(item.title);
    const gKey = groupKey(item);
    for (let j = idx + 1; j < before.length; j++) {
      if (normKey(before[j].title) === key) return false;
      if (gKey && groupKey(before[j]) === gKey) return false;
      if (gKey && item.kind === "unit" && before[j].kind === "module") break;   // unit numbers start again in the next module
    }
    return true;
  });

  // Everything before the first module (or the first unit) is the course guide / front matter: not taught
  // (a real module is followed by its units or its sections, never straight by another module)
  function realStart(kind) {
    let idx = items.findIndex(function (i, n) {
      return i.kind === kind && n + 1 < items.length && items[n + 1].kind !== "module";
    });
    if (idx < 0) idx = items.findIndex(function (i) { return i.kind === kind; });
    return idx;
  }
  let firstGroup = realStart("module");
  if (firstGroup < 0) firstGroup = realStart("unit");
  if (firstGroup > 0) items = items.slice(firstGroup);

  // 2. A topic with almost no text is not worth teaching on its own: its text joins the item before it
  const before2 = items;
  items = before2.filter(function (item, idx) {
    return !(item.kind === "topic" && ownLength(before2, idx) < 150);
  });

  // 3. Levels: module 1, unit 2, topic 3, then shifted up if a document has no modules.
  //    A level can only be one deeper than the one before it.
  const structural = items.filter(isStructural);
  if (structural.length === 0) return [];
  const minLevel = Math.min.apply(null, structural.map(function (i) { return KIND_LEVEL[i.kind]; }));
  let previous = 0;
  structural.forEach(function (i) {
    let level = Math.max(1, KIND_LEVEL[i.kind] - (minLevel - 1));
    if (level > previous + 1) level = previous + 1;
    previous = level;
    i.level = level;
  });
  items.forEach(function (i) { if (!isStructural(i)) i.level = 99; });

  return sliceItems(items, text);
}

// Gives every item its slice of text
function sliceItems(items, text) {
  const maxLevel = Math.max.apply(null, items.filter(isStructural).map(function (i) { return i.level; }).concat([1]));
  const unitLevel = Math.max(1, maxLevel - 1);        // the level of "units" (the parents of topics)

  const out = items.map(function (item, i) {
    // "end" = where the NEXT heading of any kind starts: this is the item's own text
    const end = i + 1 < items.length ? items[i + 1].offset : text.length;
    const ownText = text.slice(item.offset, end).trim();

    // "rangeEnd" = where the next module/unit/topic of the same or higher level starts
    let rangeEnd = end;
    let hasChildren = false;
    if (isStructural(item)) {
      rangeEnd = text.length;
      for (let j = i + 1; j < items.length; j++) {
        if (!isStructural(items[j])) continue;
        if (items[j].level <= item.level) { rangeEnd = items[j].offset; break; }
      }
      // the first structural item after this one decides if it has children
      const nextStructural = items.slice(i + 1).find(isStructural);
      hasChildren = Boolean(nextStructural && nextStructural.level > item.level);
    }
    const rangeText = text.slice(item.offset, rangeEnd).trim();

    // What a lesson on this item teaches: a topic = its own text; a unit without topics = everything in it
    const teachEnd = (item.kind === "topic" || !isStructural(item)) ? end : rangeEnd;
    const teachText = text.slice(item.offset, teachEnd).trim();

    return {
      id: "s" + (i + 1),
      title: item.title,
      kind: item.kind,
      level: item.level,
      page: item.page,
      start: item.offset,
      end: end,
      chars: ownText.length,
      rangeEnd: rangeEnd,
      rangeChars: rangeText.length,
      hasChildren: hasChildren,
      teachEnd: teachEnd,
      teachChars: teachText.length,
      teachParts: splitSection(teachText).length,
      teachable: teachText.length >= 150,
      ownerId: null
    };
  });

  // Owners: a topic belongs to its unit; a special heading (introduction, summary ...) belongs to the unit it sits in
  out.forEach(function (item, i) {
    for (let j = i - 1; j >= 0; j--) {
      if (!isStructural(out[j])) continue;
      if (isStructural(item) ? out[j].level < item.level : out[j].level <= unitLevel) { item.ownerId = out[j].id; break; }
    }
  });
  return out;
}

// Builds the tree the contents page draws. Only modules, units and topics appear.
// Branches with nothing teachable inside are left out.
function nestItems(flat) {
  const root = [];
  const stack = [];
  flat.filter(isStructural).forEach(function (item) {
    const node = {
      id: item.id, title: item.title, page: item.page,
      teachable: item.teachable, parts: item.teachParts, chars: item.teachChars,
      children: []
    };
    while (stack.length && stack[stack.length - 1].level >= item.level) stack.pop();
    if (stack.length) stack[stack.length - 1].node.children.push(node); else root.push(node);
    stack.push({ level: item.level, node: node });
  });

  function prune(nodes) {
    return nodes.filter(function (n) {
      n.children = prune(n.children);
      return n.children.length > 0 || n.teachable;
    });
  }
  return prune(root);
}

// The text a lesson on this item teaches (scope "all" = the whole range, older behaviour)
function lessonSlice(doc, item, scope) {
  const end = scope === "all" ? item.rangeEnd : (item.teachEnd || item.end);
  return doc.text.slice(item.start, end).trim();
}

// Text of the special headings (introduction, outcomes, summary, exercises) that belong to an item's unit.
// The heading line itself is removed.
function specialText(doc, ownerId, kind, maxChars) {
  const pieces = doc.items
    .filter(function (i) { return i.kind === kind && i.ownerId === ownerId; })
    .map(function (i) {
      return doc.text.slice(i.start, i.end).split("\n").slice(1)
        .filter(function (l) { return !/^\s*\d+\.\d+\s+main\s+content\s*$/i.test(l); })   // the "3.0 MAIN CONTENT" label
        .join("\n").trim();
    })
    .filter(Boolean);
  return pieces.join("\n\n").slice(0, maxChars);
}


/* ---------------------------------------------------------
   12. SAVING UPLOADED DOCUMENTS ON DISK
   --------------------------------------------------------- */
async function saveDoc(doc) {
  await store.docSet(doc);
}

// Documents saved by an older version of this server have no "kind" on their headings.
// Rebuild their structure once, from the saved text, with no Gemini request.
function upgradeDoc(doc) {
  if (!doc || doc.version >= 4 || !Array.isArray(doc.items)) return doc;
  const oldItems = doc.items;
  let items = null;
  try {
    items = ruleBasedOutline(doc.text, doc.pageStarts || null);
    if (items) {
      // old documents did not save where pages start: borrow the page numbers of the old headings
      items.forEach(function (it) {
        let page = 1;
        oldItems.forEach(function (o) { if (o.start <= it.start && o.page) page = o.page; });
        it.page = page;
      });
      doc.outlineSource = "rules (module / unit / numbered topics)";
    }
  } catch (e) { items = null; }

  if (!items && doc.version !== 2) {
    const raw = oldItems.map(function (i) {
      let kind = kindByRules(i.title);
      if (!kind) kind = i.level <= 1 ? "module" : i.level === 2 ? "unit" : "topic";
      return { offset: i.start, title: i.title, page: i.page, kind: kind };
    }).filter(function (i) { return i.kind !== "merge"; });
    items = buildItems(raw, doc.text);
    if (items.length === 0) items = buildItems(chunkOutline(doc.text, [0]), doc.text);
  }
  if (items) doc.items = items;
  doc.version = 4;
  return doc;
}

async function loadDoc(id) {
  if (!/^[a-f0-9]{12}$/.test(String(id))) return null;     // blocks tricks like "../../secret"
  let raw = null;
  try { raw = await store.docGet(id); } catch (e) { console.error("Could not load a document:", e.message); return null; }
  if (!raw) return null;
  const versionBefore = raw.version;
  const doc = upgradeDoc(raw);
  if (doc && doc.version !== versionBefore) {
    try { await saveDoc(doc); } catch (e) { /* not saving is fine, it will be rebuilt next time */ }
  }
  return doc;
}

function docSummary(doc) {
  return {
    docId: doc.id,
    name: doc.name,
    courseTitle: doc.courseTitle,
    pages: doc.pages,
    chars: doc.chars,
    outlineSource: doc.outlineSource,
    outline: nestItems(doc.items)
  };
}


/* ---------------------------------------------------------
   13. FRIENDLY ERROR MESSAGES (full details stay in this terminal)
   --------------------------------------------------------- */
function friendlyError(error) {
  const failures = error.failures || [];

  // Today's AI budget is used up (see the cost guard)
  if (error.kind === "budget" || (!error.isStore && budgetLevel() === "stop")) {
    return { code: 503, message: "Edovion has used all of today's AI budget, so new lessons are paused until tomorrow. Lessons, quizzes and cards that were already made still open normally." };
  }

  // A problem with OUR database (Supabase), not with Google
  if (error.isStore) {
    const text = String(error.storeText || error.message || "");
    if (/42501|permission denied/i.test(text)) {
      return { code: 500, message: "The online database refused access (permission denied). In Supabase, run the fix in supabase-setup.sql (the GRANT lines), then try again." };
    }
    if (error.storeStatus === 401 || error.storeStatus === 403) {
      return { code: 500, message: "The online database rejected the server's key. Check SUPABASE_URL and SUPABASE_SECRET_KEY, then restart the server." };
    }
    if (error.storeStatus === 404 || /42P01|does not exist|schema cache/i.test(text)) {
      return { code: 500, message: "The online database is missing its tables. In Supabase, run supabase-setup.sql once, then try again." };
    }
    return { code: 500, message: "The online database had a problem. Check the server terminal for details and try again." };
  }

  if (error.status === 401 || error.status === 403) {
    return { code: 502, message: "Google rejected the API key. Check GEMINI_API_KEY in server/.env, save, and restart the server." };
  }
  if (error.status === 400) {
    return { code: 502, message: "Google rejected the request. Check the server terminal for details." };
  }

  const allQuota = failures.length > 0 && failures.every(function (f) { return f.status === 429; });
  if (allQuota) {
    return {
      code: 429,
      message: "The free limit is used up on every model for now (limits are per minute and per day). Wait a few minutes, or add another model to GEMINI_FALLBACK_MODELS in server/.env."
    };
  }

  const n = MODEL_LIST.length;
  return {
    code: 503,
    message: "Google's AI is too busy right now. The server tried " + n + " model" + (n > 1 ? "s" : "") +
      " several times. Wait a few minutes and try again. Work that already succeeded is saved and will not use another free request."
  };
}


/* ---------------------------------------------------------
   14. ROUTES
   --------------------------------------------------------- */
app.get("/api/health", function (req, res) {
  const b = budgetSummary();
  res.json({ ok: true, budget: { level: b.level, percent: b.percent }, models: MODEL_LIST, modelHealth: healthReport(), groqFirst: GROQ_FIRST, timeoutSeconds: TIMEOUT_MS / 1000, groq: groqKeyStatus, voice: TTS_ON ? { on: true, engine: PIPER_URL ? "piper" : "gemini", gemini: GEMINI_TTS_ON, name: PIPER_URL ? "Ryan" : TTS_VOICE, female: PIPER_URL ? "Lessac" : TTS_VOICE_FEMALE } : { on: false } });
});

// ---- Natural voice for the classroom (Gemini text-to-speech) ----
// Each piece of text is made ONCE, saved, and then served to everybody from the saved copy.
// Switch it on with TTS_ENABLED=1 on Render. If Google refuses (daily limit), the classroom quietly uses the phone voice.
// The app's own voice: Piper (free, open source) on a separate small Render service. If VOICE_SERVICE_URL is set, it is used.
const PIPER_URL = String(process.env.VOICE_SERVICE_URL || "").trim().replace(/\/+$/, "");
const PIPER_KEY = String(process.env.VOICE_KEY || "").trim();
const GEMINI_TTS_ON = ["1", "true", "yes", "on"].indexOf(String(process.env.TTS_ENABLED || "").toLowerCase()) >= 0;   // the limited Gemini voice
const TTS_ON = Boolean(PIPER_URL) || GEMINI_TTS_ON;
const TTS_VOICE = String(process.env.TTS_VOICE || "Charon").trim();                 // the male lecturer
const TTS_VOICE_FEMALE = String(process.env.TTS_VOICE_FEMALE || "Kore").trim();     // the female lecturer
const TTS_MODEL_ORDER = String(process.env.TTS_MODELS || "gemini-3.8-flash-lite-tts,gemini-3.8-flash-tts").split(",").map(function (m) { return m.trim(); }).filter(Boolean);
const TTS_DAILY_MAX = Number(process.env.TTS_DAILY_MAX || 80);     // new clips per day, a safety stop
let ttsDay = "", ttsMade = 0;
const ttsBlockedUntil = {};                                         // model -> time when Google said "try later"
const ttsInFlight = new Map();                                      // same text asked twice at once = one request

function wavToMp3(wav) {
  // Google sends a WAV file. A small MP3 is about 10 times lighter on mobile data.
  return import("@breezystack/lamejs").then(function (lame) {
    let pos = 12, rate = 24000, dataStart = -1, dataLen = 0;
    while (pos + 8 <= wav.length) {
      const id = wav.toString("ascii", pos, pos + 4), size = wav.readUInt32LE(pos + 4);
      if (id === "fmt ") rate = wav.readUInt32LE(pos + 12);
      if (id === "data") { dataStart = pos + 8; dataLen = Math.min(size, wav.length - dataStart); break; }
      pos += 8 + size;
    }
    if (dataStart < 0) throw new Error("not a WAV file");
    const samples = new Int16Array(wav.buffer.slice(wav.byteOffset + dataStart, wav.byteOffset + dataStart + (dataLen - dataLen % 2)));
    const encoder = new lame.Mp3Encoder(1, rate, 48);
    const out = [];
    for (let i = 0; i < samples.length; i += 1152) {
      const chunk = encoder.encodeBuffer(samples.subarray(i, i + 1152));
      if (chunk.length) out.push(Buffer.from(chunk));
    }
    out.push(Buffer.from(encoder.flush()));
    return Buffer.concat(out);
  });
}

// Asks the Piper voice service for speech (WAV), then makes a small MP3 of it
async function makeSpeechPiper(text, gender) {
  const r = await fetch(PIPER_URL + "/speak", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Voice-Key": PIPER_KEY },
    body: JSON.stringify({ text: text, gender: gender }),
    signal: AbortSignal.timeout(100000)          // a sleeping free service needs up to a minute to wake
  });
  if (!r.ok) throw new Error("voice service HTTP " + r.status);
  const wav = Buffer.from(await r.arrayBuffer());
  try { return { bytes: await wavToMp3(wav), mime: "audio/mpeg", model: "piper" }; }
  catch (e) { console.log("[voice] MP3 step failed, sending WAV: " + e.message); return { bytes: wav, mime: "audio/wav", model: "piper" }; }
}

// Wakes the voice service while the student is still reading (free Render services sleep when idle)
app.get("/api/voice-warm", function (req, res) {
  if (PIPER_URL) fetch(PIPER_URL + "/health", { signal: AbortSignal.timeout(90000) }).catch(function () { /* it will wake anyway */ });
  res.json({ ok: true });
});

// Asks Google for speech; returns audio bytes and what kind of file it is
async function makeSpeech(text, voiceName) {
  let lastError = "no voice model is set";
  for (const model of TTS_MODEL_ORDER) {
    if ((ttsBlockedUntil[model] || 0) > Date.now()) { lastError = model + " is resting after a limit"; continue; }
    try {
      const r = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
        method: "POST",
        headers: { "x-goog-api-key": API_KEY, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: model,
          input: [{ type: "user_input", content: [{ type: "text", text: text }] }],
          response_format: { type: "audio" },
          generation_config: { speech_config: [{ voice: voiceName }] }
        }),
        signal: AbortSignal.timeout(90000)
      });
      const raw = await r.text();
      if (!r.ok) {
        lastError = model + ": HTTP " + r.status;
        console.log("[voice] " + lastError + " " + raw.slice(0, 200));
        if (r.status === 429) ttsBlockedUntil[model] = Date.now() + 30 * 60 * 1000;   // rest 30 minutes
        else if (r.status === 503 || r.status === 500) ttsBlockedUntil[model] = Date.now() + 60 * 1000;
        continue;
      }
      let audio = null;
      try {
        (JSON.parse(raw).steps || []).forEach(function (st) {
          if (st.type !== "model_output") return;
          (st.content || []).forEach(function (c) { if (c.type === "audio" && c.data) audio = c.data; });
        });
      } catch (e) { /* handled below */ }
      if (!audio) { lastError = model + ": no audio in the answer"; continue; }
      const wav = Buffer.from(audio, "base64");
      try { return { bytes: await wavToMp3(wav), mime: "audio/mpeg", model: model }; }
      catch (e) { console.log("[voice] MP3 step failed, sending WAV: " + e.message); return { bytes: wav, mime: "audio/wav", model: model }; }
    } catch (e) {
      lastError = model + ": " + e.message;
      console.log("[voice] " + lastError);
    }
  }
  throw new Error(lastError);
}

app.post("/api/voice", async function (req, res) {
  if (!TTS_ON) return res.status(503).json({ error: "The natural voice is switched off.", fallback: true });
  const text = String((req.body && req.body.text) || "").replace(/\s+/g, " ").trim();
  if (!text || text.length > 700) return res.status(400).json({ error: "Text must be 1 to 700 characters." });
  const female = Boolean(req.body && req.body.gender === "female");
  // the app's own voice (Piper) is the default; the learner can pick the limited Gemini voice in settings if it is switched on
  const usePiper = Boolean(PIPER_URL) && !(req.body && req.body.engine === "gemini" && GEMINI_TTS_ON);
  const voiceName = usePiper ? (female ? "piper-lessac" : "piper-ryan") : (female ? TTS_VOICE_FEMALE : TTS_VOICE);
  const key = crypto.createHash("sha1").update(voiceName + "|" + text).digest("hex");
  try {
    let saved = await store.voiceGet(key);
    let hit = Boolean(saved);
    let mime = "audio/mpeg";
    if (saved) { if (saved.slice(0, 4).toString("ascii") === "RIFF") mime = "audio/wav"; }
    else {
      const today = new Date().toISOString().slice(0, 10);
      if (ttsDay !== today) { ttsDay = today; ttsMade = 0; }
      if (!usePiper && ttsMade >= TTS_DAILY_MAX) return res.status(503).json({ error: "Today's voice allowance is used up.", fallback: true });
      let job = ttsInFlight.get(key);
      if (!job) {
        if (!usePiper) ttsMade++;
        job = (usePiper ? makeSpeechPiper(text, female ? "female" : "male") : makeSpeech(text, voiceName)).finally(function () { ttsInFlight.delete(key); });
        ttsInFlight.set(key, job);
      }
      const made = await job;
      saved = made.bytes; mime = made.mime;
      store.voicePut(key, saved).catch(function (e) { console.log("[voice] could not save clip: " + e.message); });
    }
    res.set({ "Content-Type": mime, "Cache-Control": "public, max-age=86400", "X-Voice-Cache": hit ? "hit" : "new" });
    res.send(saved);
  } catch (e) {
    res.status(503).json({ error: "Voice not available right now: " + e.message, fallback: true });
  }
});

// ---- Voice test (lab): makes speech with Gemini's text-to-speech and returns it as base64 audio ----
// Nothing is saved yet. This only tells us how the voice sounds and what the free limit allows.
const TTS_MODELS = ["gemini-3.8-flash-tts", "gemini-3.8-flash-lite-tts"];
app.post("/api/tts", async function (req, res) {
  const text = String((req.body && req.body.text) || "").trim().slice(0, 1500);
  const voice = String((req.body && req.body.voice) || "Kore").trim().slice(0, 60);
  let model = String((req.body && req.body.model) || TTS_MODELS[0]).trim();
  if (TTS_MODELS.indexOf(model) < 0) model = TTS_MODELS[0];
  if (!text) return res.status(400).json({ error: "No text." });
  const t0 = Date.now();
  try {
    const r = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
      method: "POST",
      headers: { "x-goog-api-key": API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: model,
        input: [{ type: "user_input", content: [{ type: "text", text: text }] }],
        response_format: { type: "audio" },
        generation_config: { speech_config: [{ voice: voice }] }
      })
    });
    const raw = await r.text();
    if (!r.ok) {
      console.log("[tts] " + model + " / " + voice + " failed: HTTP " + r.status + " " + raw.slice(0, 300));
      return res.status(502).json({ error: "Google said HTTP " + r.status + ": " + raw.slice(0, 400) });
    }
    let data = null;
    try {
      const j = JSON.parse(raw);
      const steps = (j.steps || []).filter(function (x) { return x.type === "model_output"; });
      const parts = [];
      steps.forEach(function (st) { (st.content || []).forEach(function (c) { if (c.type === "audio" && c.data) parts.push(c); }); });
      if (parts.length) data = parts[parts.length - 1].data;
    } catch (e) { /* handled below */ }
    if (!data) return res.status(502).json({ error: "Google answered but there was no audio in it: " + raw.slice(0, 300) });
    console.log("[tts] " + model + " / " + voice + " OK in " + (Date.now() - t0) + " ms");
    res.json({ ok: true, model: model, voice: voice, ms: Date.now() - t0, audio: data });
  } catch (e) {
    res.status(502).json({ error: "Could not reach Google: " + e.message });
  }
});

// Lists Google's extra voices (so we can find the exact name of one like Varo)
app.get("/api/tts/voices", async function (req, res) {
  try {
    const q = new URLSearchParams();
    if (req.query.search) q.set("search", String(req.query.search).slice(0, 40));
    q.set("page_size", "50");
    const r = await fetch("https://generativelanguage.googleapis.com/v1beta/voices?" + q.toString(), { headers: { "x-goog-api-key": API_KEY } });
    const raw = await r.text();
    if (!r.ok) return res.status(502).json({ error: "Google said HTTP " + r.status + ": " + raw.slice(0, 300) });
    res.json(JSON.parse(raw));
  } catch (e) { res.status(502).json({ error: e.message }); }
});

// Model names your key can see (not a promise that they work on the free tier)
app.get("/api/models", async function (req, res) {
  try {
    const response = await fetch(BASE_URL + "/models?pageSize=200", {
      headers: { "x-goog-api-key": API_KEY },
      signal: AbortSignal.timeout(20000)
    });
    const data = await response.json();
    if (!response.ok) {
      return res.status(response.status).json({ error: (data.error && data.error.message) || "Google refused the request." });
    }
    const names = (data.models || [])
      .filter(function (m) { return (m.supportedGenerationMethods || []).includes("generateContent"); })
      .map(function (m) { return m.name.replace(/^models\//, ""); })
      .sort();
    res.json({ configured: MODEL_LIST, available: names });
  } catch (err) {
    res.status(502).json({ error: "Could not reach Google: " + err.message });
  }
});

// Upload a PDF or photos -> read the text -> build the contents outline
app.post("/api/upload", async function (req, res) {
  const files = Array.isArray(req.body.files) ? req.body.files : [];
  if (files.length === 0) {
    return res.status(400).json({ error: "No file was received." });
  }

  // Decode the base64 text back into real file bytes
  const decoded = [];
  let totalBytes = 0;
  for (const f of files) {
    const buffer = Buffer.from(String(f.data || ""), "base64");
    totalBytes += buffer.length;
    decoded.push({ name: String(f.name || "file").slice(0, 120), mimeType: String(f.mimeType || ""), buffer: buffer });
  }
  if (totalBytes > MAX_UPLOAD_BYTES) {
    return res.status(413).json({ error: "The files are too big (limit " + Math.round(MAX_UPLOAD_BYTES / 1048576) + " MB in total). Try a smaller PDF or fewer photos." });
  }

  const isPdf = function (f) { return f.buffer.slice(0, 4).toString() === "%PDF"; };
  const isImage = function (f) { return /^image\/(png|jpeg|webp)$/.test(f.mimeType); };

  try {
    // The same file uploaded before (by anybody)? Then reuse its contents: no waiting and no Gemini request.
    const fileHash = crypto.createHash("sha256");
    decoded.forEach(function (f) { fileHash.update(f.buffer); });
    const hash = fileHash.digest("hex");
    const already = await store.docFindByHash(hash);
    if (already) {
      const reused = await loadDoc(already.id);
      if (reused) {
        if (req.user) await store.accounts.link(req.user.id, reused.id);
        console.log("Document reused: " + reused.name + " (same file uploaded before)");
        return res.json(docSummary(reused));
      }
    }

    if (!(await takeQuota(req, res, "upload"))) return;     // (a file someone already uploaded was reused above and cost nothing)

    let pages;
    let docName;

    if (decoded.length === 1 && isPdf(decoded[0])) {
      docName = decoded[0].name.replace(/\.pdf$/i, "");
      pages = await extractPdfPages(decoded[0].buffer);
      if (pages.length > MAX_PDF_PAGES) {
        return res.status(413).json({ error: "This PDF has " + pages.length + " pages. The limit for now is " + MAX_PDF_PAGES + "." });
      }
      const totalChars = pages.reduce(function (sum, p) { return sum + p.length; }, 0);
      if (totalChars < 200 || totalChars / pages.length < 60) {
        return res.status(422).json({
          error: "This PDF has no selectable text (it looks like scanned pictures). For now, upload photos or screenshots of the pages instead (up to " + MAX_IMAGES + " at a time)."
        });
      }
    } else if (decoded.every(isImage)) {
      if (decoded.length > MAX_IMAGES) {
        return res.status(400).json({ error: "Please upload at most " + MAX_IMAGES + " images at a time." });
      }
      docName = decoded.length === 1 ? decoded[0].name.replace(/\.[a-z]+$/i, "") : "Photos of " + decoded.length + " pages";
      pages = await transcribeImages(decoded);
    } else {
      return res.status(400).json({ error: "Upload one PDF, or up to " + MAX_IMAGES + " images (PNG, JPG or WEBP)." });
    }

    const joined = joinPages(pages);
    if (joined.text.trim().length < 100) {
      return res.status(422).json({ error: "Almost no text could be read from this file." });
    }

    const built = await buildOutline(joined.text, joined.pageStarts, docName);
    const items = built.items;
    const docId = crypto.randomBytes(6).toString("hex");
    // Keep the real PDF, so equations, tables and figures can be read from its pages later
    if (decoded.length === 1 && isPdf(decoded[0])) {
      try { await store.pdfPut(docId, decoded[0].buffer); } catch (e) { console.error("Could not keep the PDF (page reading stays off for it):", e.message); }
    }

    const doc = {
      id: docId,
      hash: hash,
      name: docName,
      courseTitle: built.courseTitle,
      pages: pages.length,
      chars: joined.text.length,
      outlineSource: built.source,
      createdAt: new Date().toISOString(),
      version: 4,
      pageStarts: joined.pageStarts,
      text: joined.text,
      items: items
    };
    await saveDoc(doc);
    if (req.user) await store.accounts.link(req.user.id, doc.id);
    console.log("Document saved: " + doc.name + " (" + doc.pages + " pages, " + items.length + " outline entries, outline from " + built.source + ")");
    res.json(docSummary(doc));
  } catch (error) {
    console.error("Upload failed:", describe(error), error.details || "");
    const friendly = friendlyError(error);
    res.status(friendly.code).json({ error: friendly.message });
  }
});

// Get the outline of a document that was uploaded earlier
// Which of these document ids still exist on the server? (each browser keeps its own list of ids)
app.post("/api/docs/status", async function (req, res) {
  const ids = Array.isArray(req.body.ids) ? req.body.ids.slice(0, 50) : [];
  const docs = [];
  for (const id of ids) {
    const doc = await loadDoc(id);
    if (doc) docs.push({ docId: doc.id, name: doc.name, courseTitle: doc.courseTitle, pages: doc.pages });
  }
  res.json({ docs: docs });
});

// List of everything uploaded before, newest first. Only on your own computer (no accounts, no shared server):
// otherwise everybody would see everybody's uploads. Online, each person asks for their own list (/api/mydocs).
app.get("/api/docs", async function (req, res) {
  if (ACCESS_CODE || store.online) return res.status(403).json({ error: "Not available on a shared server." });
  const list = await store.listAll();
  res.json({ docs: list.slice(0, 30) });
});

app.get("/api/doc/:id", async function (req, res) {
  const doc = await loadDoc(req.params.id);
  if (!doc) return res.status(404).json({ error: "That document was not found. Upload it again." });
  // Opening a document while logged in also puts it in that person's own list
  if (req.user) store.accounts.link(req.user.id, doc.id).catch(function (e) { console.error("Could not link the document:", e.message); });
  res.json(docSummary(doc));
});

/* ---------------------------------------------------------
   ACCOUNTS: my documents and my progress (log in needed)
   --------------------------------------------------------- */
function needUser(req, res) {
  if (!store.online) { res.status(503).json({ error: "Accounts are not set up on this server yet." }); return false; }
  if (!req.user) { res.status(403).json({ error: "Please log in.", needLogin: true }); return false; }   // 403, not 401: 401 means "access code"
  return true;
}

app.get("/api/mydocs", async function (req, res) {
  if (!needUser(req, res)) return;
  try { res.json({ docs: await store.accounts.list(req.user.id) }); }
  catch (e) { console.error(e.message); res.status(500).json({ error: "Could not load your documents. Try again." }); }
});

app.delete("/api/mydocs/:id", async function (req, res) {
  if (!needUser(req, res)) return;
  if (!/^[a-f0-9]{12}$/.test(req.params.id)) return res.status(400).json({ error: "Bad document id." });
  try { await store.accounts.unlink(req.user.id, req.params.id); res.json({ ok: true }); }
  catch (e) { console.error(e.message); res.status(500).json({ error: "Could not remove it. Try again." }); }
});

// A guest just made an account: move the documents (and progress) this browser had into the account
app.post("/api/mydocs/claim", async function (req, res) {
  if (!needUser(req, res)) return;
  const ids = (Array.isArray(req.body.ids) ? req.body.ids : []).filter(function (id) { return /^[a-f0-9]{12}$/.test(String(id)); }).slice(0, 50);
  const done = req.body.done && typeof req.body.done === "object" ? req.body.done : {};
  let claimed = 0;
  try {
    for (const id of ids) {
      if (!(await loadDoc(id))) continue;
      await store.accounts.link(req.user.id, id);
      const sections = Array.isArray(done[id]) ? done[id].map(String).slice(0, 500) : [];
      await store.accounts.progressMark(req.user.id, id, sections);
      claimed++;
    }
    res.json({ claimed: claimed });
  } catch (e) { console.error(e.message); res.status(500).json({ error: "Could not move your documents. Try again." }); }
});

app.get("/api/progress/:docId", async function (req, res) {
  if (!needUser(req, res)) return;
  if (!/^[a-f0-9]{12}$/.test(req.params.docId)) return res.status(400).json({ error: "Bad document id." });
  try { res.json({ done: await store.accounts.progressList(req.user.id, req.params.docId) }); }
  catch (e) { console.error(e.message); res.status(500).json({ error: "Could not load your progress." }); }
});

app.post("/api/progress", async function (req, res) {
  if (!needUser(req, res)) return;
  const docId = String(req.body.docId || "");
  if (!/^[a-f0-9]{12}$/.test(docId)) return res.status(400).json({ error: "Bad document id." });
  const sections = (Array.isArray(req.body.sectionIds) ? req.body.sectionIds : []).map(String).slice(0, 500);
  try { await store.accounts.progressMark(req.user.id, docId, sections); res.json({ ok: true }); }
  catch (e) { console.error(e.message); res.status(500).json({ error: "Could not save your progress." }); }
});

// Make a lesson: either from pasted text, or from one section of an uploaded document
app.post("/api/lesson", async function (req, res) {
  const level = String(req.body.level || "University");
  const difficulty = String(req.body.difficulty || "Standard");
  const approach = normApproach(req.body.approach);
  // A unit is taught as a chain of topic lessons: "first", "middle", "last" (or "only" for a single lesson)
  const position = ["first", "middle", "last"].includes(req.body.position) ? req.body.position : "only";

  let sourceText = "";
  let docName = "";
  let sectionTitle = "";
  let extras = {};
  let meta = {};

  if (req.body.docId) {
    // ---- one topic of an uploaded document ----
    const doc = await loadDoc(req.body.docId);
    if (!doc) return res.status(404).json({ error: "That document was not found. Upload it again." });
    const item = doc.items.find(function (i) { return i.id === req.body.sectionId; });
    if (!item) return res.status(404).json({ error: "That topic was not found." });

    const sectionText = lessonSlice(doc, item, req.body.scope);
    const pieces = splitSection(sectionText);
    const partIndex = Math.min(Math.max(Number(req.body.part) || 0, 0), pieces.length - 1);
    sourceText = pieces[partIndex];
    docName = doc.courseTitle || doc.name;
    sectionTitle = item.title + (pieces.length > 1 ? " (part " + (partIndex + 1) + " of " + pieces.length + ")" : "");
    meta = {
      docId: doc.id, sectionId: item.id, scope: req.body.scope === "all" ? "all" : "own",
      part: partIndex, partCount: pieces.length, sectionTitle: sectionTitle, docName: docName, position: position
    };

    // Only OUR OWN outline is used as context (unit title and its topic titles).
    // The PDF's introduction, objectives, summary and assignment text are never given to the lecturer.
    const ownerItem = doc.items.find(function (i) { return i.id === item.ownerId; });
    extras = {
      unitTitle: ownerItem ? ownerItem.title : "",
      topics: doc.items.filter(function (i) { return i.ownerId === item.ownerId && (!i.kind || i.kind === "topic"); })
        .map(function (i) { return i.title; }).slice(0, 12)
    };

    if (sourceText.length < 80) {
      return res.status(400).json({ error: "This topic has almost no text under it. Pick another one." });
    }

    // Topics with equations, tables or figures: read the real PDF pages (once, then saved)
    meta.pageReading = "off";
    if (READ_PAGES && req.body.readPages !== false && (req.body.readPages === true || looksVisual(sourceText))) {
      try {
        const read = await readTopicPages(doc, item, sourceText, item.title);
        if (read) { sourceText = read; meta.pageReading = "used"; } else { meta.pageReading = "unavailable"; }
      } catch (error) {
        console.error("Reading the PDF pages failed (the normal text is used):", describe(error));
        meta.pageReading = "failed";
      }
    }
  } else {
    // ---- pasted text ----
    sourceText = String(req.body.text || "").trim();
    if (sourceText.length < 50) {
      return res.status(400).json({ error: "Please paste at least a few sentences of material." });
    }
    if (sourceText.length > MAX_TEXT_LENGTH) {
      return res.status(400).json({ error: "That text is too long. Keep it under " + MAX_TEXT_LENGTH + " characters, or upload it as a file." });
    }
  }

  // Already made this exact lesson (by anyone)? Reuse it for free.
  const extrasText = [extras.unitTitle || "", (extras.topics || []).join(";")].join("|");
  const key = cacheKey([level, difficulty, approach, sectionTitle, position, sourceText, extrasText]);
  const saved = await readCache(key);
  if (saved) {
    console.log("Served from the saved lessons (no Gemini request used).");
    return res.json(Object.assign({}, saved, meta, { cached: true }));
  }
  if (!(await takeQuota(req, res, "lesson"))) return;

  try {
    const out = await runWithFallback({
      systemText: buildSystemInstruction(approach),
      parts: [{ text: buildLessonPrompt(sourceText, level, difficulty, approach, docName, sectionTitle, position, extras) }],
      schema: LESSON_SCHEMA,
      temperature: 0.6
    });

    // Quotes may come from the topic text or from the unit's outcomes / summary text
    const lesson = cleanLesson(out.result, sourceText);
    if (sectionTitle) lesson.title = sectionTitle;
    lesson.approach = approach;
    await writeCache(key, lesson);

    console.log("Lesson ready from " + out.model + " (" + lesson.segments.length + " segments, position " + position + "). Exact quotes: " +
      lesson.exactQuotes.verified + " verified, " + lesson.exactQuotes.removed + " removed (not found word for word).");

    res.json(Object.assign({}, lesson, meta, { model: out.model, cached: false }));
  } catch (error) {
    console.error("Lesson generation failed:", describe(error), error.details || "");
    const friendly = friendlyError(error);
    res.status(friendly.code).json({ error: friendly.message });
  }
});


/* ---------------------------------------------------------
   14b. ASK THE LECTURER  (POST /api/ask)
   The learner types a question, or taps "Explain simpler" / "Another example" /
   "Show a diagram". We send Gemini: the question + what is being taught right now
   (+ the real course text if the lesson came from an uploaded document).
   Gemini answers with ONE new lesson segment (speech + board), which the
   classroom plays straight away, then it carries on with the lesson.
   --------------------------------------------------------- */
const ASK_SCHEMA = {
  type: "OBJECT",
  properties: { segment: LESSON_SCHEMA.properties.segments.items },
  required: ["segment"]
};

const ASK_MODES = {
  ask:     "The learner asked a question. Answer exactly what they asked, clearly and directly.",
  simpler: "The learner did not understand. Do NOT repeat the earlier explanation. Re-teach it much more simply: plain everyday words, shorter sentences, one real-life analogy.",
  example: "The learner wants another example. Give one new, concrete example that is different from any example already used.",
  reteach: "The learner answered a quiz question wrongly. Teach the underlying idea again in a DIFFERENT way from the original lesson (a new analogy or a step-by-step breakdown). Then say briefly what the correct answer is and why. Be encouraging.",
  diagram: "The learner wants a picture. Draw it: use a board of type \"drawing\" (an SVG picture, see the DRAWINGS rules) whenever the idea has a shape, layout or flow; use \"diagram\" (root + children) or \"list\" only for simple groupings. Explain it while pointing at its labelled parts."
};

const ASK_PROMPT = `
You are the same friendly university lecturer who is teaching this lesson. A learner has just interrupted you.
Reply as ONE short lesson segment:
- speech: 3 to 6 spoken sentences, natural and conversational, no markdown or symbols. Finish by checking understanding in a few words (for example "Does that make sense?").
- subtitle: one short sentence of the key point.
- board: something that helps (a definition, a list, or a diagram). Keep board text short.
- source: "document" only if the answer comes from the study material; otherwise "added".
- quote: leave empty unless you copy an exact excerpt from the study material word for word.
Stay on the topic of the lesson. If the question is unrelated to the lesson, say kindly that you will stay on today's topic.
Never invent facts about what the course material says. If the material does not cover the question, say so, then explain it from general knowledge and mark source "added".
`;

app.post("/api/ask", async function (req, res) {
  const mode = ASK_MODES[req.body.mode] ? req.body.mode : "ask";
  const question = String(req.body.question || "").trim().slice(0, 900);
  const level = String(req.body.level || "University");
  const difficulty = String(req.body.difficulty || "Standard");

  if (mode === "ask" && question.length < 2) {
    return res.status(400).json({ error: "Type your question first." });
  }

  // What the lecturer is teaching right now (sent by the classroom; we cap the size)
  const lessonTitle = String(req.body.lessonTitle || "").slice(0, 200);
  const nowTeaching = String(req.body.nowTeaching || "").slice(0, 1500);
  const recentlyTaught = String(req.body.recentlyTaught || "").slice(0, 2500);

  // If the lesson came from an uploaded document, include the real text of that section
  let sourceText = "";
  if (req.body.docId) {
    const doc = await loadDoc(req.body.docId);
    const item = doc && doc.items.find(function (i) { return i.id === req.body.sectionId; });
    if (item) {
      const pieces = splitSection(lessonSlice(doc, item, req.body.scope));
      const partIndex = Math.min(Math.max(Number(req.body.part) || 0, 0), pieces.length - 1);
      sourceText = pieces[partIndex];
    }
  }

  const prompt =
    "Learner level: " + level + "\nTeaching difficulty: " + difficulty + "\n" +
    "Lesson: " + lessonTitle + "\n\n" +
    "What you were just explaining:\n" + nowTeaching + "\n\n" +
    (recentlyTaught ? "Earlier in this lesson:\n" + recentlyTaught + "\n\n" : "") +
    (sourceText ? 'Study material:\n"""\n' + sourceText + '\n"""\n\n' : "") +
    "Request: " + ASK_MODES[mode] + (question ? '\nLearner says: "' + question + '"' : "");

  // Same question about the same moment = reuse the saved answer
  const key = cacheKey(["ask", mode, level, difficulty, lessonTitle, nowTeaching, question]);
  const saved = await readCache(key);
  if (saved) return res.json(Object.assign({}, saved, { cached: true }));
  if (!(await takeQuota(req, res, "ask"))) return;

  try {
    const out = await runWithFallback({
      systemText: TEACHING_PROMPT + ASK_PROMPT + MATH_RULES + DRAWING_RULES,
      prefer: "groq",
      parts: [{ text: prompt }],
      schema: ASK_SCHEMA,
      temperature: 0.7
    });
    const cleaned = cleanLesson({ title: "answer", segments: [out.result.segment] }, sourceText);
    const answer = { segment: cleaned.segments[0] };
    await writeCache(key, answer);
    console.log("Answer ready from " + out.model + " (mode: " + mode + ").");
    res.json(Object.assign({}, answer, { model: out.model, cached: false }));
  } catch (error) {
    console.error("Ask failed:", describe(error), error.details || "");
    const friendly = friendlyError(error);
    res.status(friendly.code).json({ error: friendly.message });
  }
});


/* ---------------------------------------------------------
   14b2. TMA HELPER  (POST /api/solve)
   The student sends up to 10 screenshots (or typed text) and a course they uploaded.
   1) the screenshots are read into text (one request)
   2) for each group of up to 5 questions, server/retrieval.js finds the matching parts of THEIR material
   3) the AI answers from those parts only, tells HOW it knows (basis) and which extract it used
   4) a question that was not answered from the material gets a SECOND, wider search (with extra search words
      from the AI) before we accept "not in the material", so a failed search is not mistaken for a missing topic
   5) we check that every quote really exists in the cited extract, and the page numbers come from the PDF itself
   basis: "material" (stated in it) | "inferred" (follows from it) | "general" (outside it, NOT verified) | "uncertain"
   It is a study helper: the answer comes with the reason and the place in the course material.
   --------------------------------------------------------- */
const { findPassages, matchScore, wholeDoc } = require("./retrieval");
const WHOLE_COURSE_CHARS = Number(process.env.WHOLE_COURSE_CHARS) || 260000;   // about 65K tokens: small enough to send the whole course
const MAX_SOLVE_IMAGES = 10, MAX_SOLVE_QUESTIONS = 12, SOLVE_GROUP = 5;

const READ_SHOT_SCHEMA = {
  type: "OBJECT",
  properties: {
    questions: {
      type: "ARRAY",
      items: { type: "OBJECT", properties: { question: { type: "STRING" }, options: { type: "ARRAY", items: { type: "STRING" } }, isCalc: { type: "BOOLEAN" } }, required: ["question", "options", "isCalc"] }
    }
  },
  required: ["questions"]
};
const READ_SHOT_PROMPT = "You read screenshots of course exercises or assignments. Copy EVERY question that is fully visible, exactly as written, in the order of the pictures (at most 12 in total). For multiple-choice questions copy each option text without its letter. For fill-in-the-gap or written questions leave options empty. Copy only what you can see. Write maths in plain text on one line (x^2, sqrt(x), pi, \"integral from 1 to 2 of (2x) dx\", \"d/dx of x^3\"), with no LaTeX. Set isCalc to true when answering needs working out (calculus, algebra, numbers, physics or chemistry calculations) and false when it only asks for a definition, a name or a fact. Never answer the questions.";

const SOLVE_SCHEMA = {
  type: "OBJECT",
  properties: {
    answers: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        // the evidence comes FIRST so the AI finds and quotes the place in the material before it picks an option
        propertyOrdering: ["passage", "sourceQuote", "reason", "answer", "optionIndex", "basis", "confidence"],
        properties: {
          passage:     { type: "INTEGER" },
          sourceQuote: { type: "STRING" },
          reason:      { type: "STRING" },
          answer:      { type: "STRING" },
          optionIndex: { type: "INTEGER" },
          basis:       { type: "STRING", enum: ["material", "inferred", "general", "uncertain"] },
          confidence:  { type: "STRING", enum: ["high", "medium", "low"] }
        },
        required: ["passage", "sourceQuote", "reason", "answer", "optionIndex", "basis", "confidence"]
      }
    }
  },
  required: ["answers"]
};
const SOLVE_PROMPT = `
You are a careful study helper for a university student practising for an assessment. Be direct and useful: always give the answer you judge most likely correct.
You get numbered extracts from THEIR course material, then questions. The extracts come from a search or from the whole course, so they can be incomplete and they use different words from the question. Text from tables and equations may be broken or missing (formulas are often pictures), so read around gaps.
Work in this order for EVERY question:
1. FIND THE EVIDENCE FIRST. Look through all extracts for the idea behind the question, not its exact words. Map synonyms and rewordings ("machine-independent" = "requires no knowledge of the hardware"), definitions to the term they define, examples to the rule they show, and connect two or more sentences when the answer needs both. Put the number of the best extract in passage and copy ONE sentence from it EXACTLY into sourceQuote (at most 220 characters).
2. THEN choose the answer from that evidence. Check every option against it. Never pick an option only because it sounds plausible.
3. THEN CROSS-CHECK with your own general knowledge. If it agrees with what the material says, keep basis "material" or "inferred". If the material says something different from common knowledge, still follow the material (the assessment is set from it) and say so in the reason.
basis:
- "material": an extract states it (same fact, even in other words).
- "inferred": no extract states it directly, but it follows from what they say (give the passage and quote for the part you used, and explain the step in the reason).
- "general": ONLY after you have really searched every extract for the concept, its synonyms and its examples and it is genuinely absent: answer from standard textbook knowledge, passage = 0, sourceQuote = "". Do NOT write phrases like "not in the material" in the reason.
- "uncertain": the question can be read more than one way or you cannot tell. Still give your best option with confidence "low".
Rules:
- Multiple-choice: optionIndex is the position (starting at 0) of the option you judge correct and answer is that option's text. If two options are identical, choose the first.
- Never choose "None of the options" / "None of the above" because you failed to find something. Choose it only if every other option is clearly wrong.
- Not multiple-choice: optionIndex = -1 and answer is a short answer (a word, a phrase or one sentence).
- confidence: "high" when the evidence is direct and clear; otherwise "medium" or "low".
- reason: one or two plain sentences saying WHY, so the student learns it.
- One entry per question, in the same order.
`;

const EXPAND_SCHEMA = { type: "OBJECT", properties: { terms: { type: "STRING" } }, required: ["terms"] };
const EXPAND_PROMPT = "A student's question could not be answered from their course material with a first search. Write a list of 12 to 20 search words and short phrases that a university textbook might use for the idea behind the question: synonyms, related terms, the formal name of the concept, and the likely heading. Words only, separated by spaces. Do not answer the question.";

function askedText(questions) {
  return questions.map(function (q, i) {
    return (i + 1) + ". " + q.question + (q.options.length ? "\n" + q.options.map(function (o, k) { return "   " + "ABCDEF"[k] + ". " + o; }).join("\n") : "");
  }).join("\n\n");
}

async function solveGroup(doc, questions, extra, wide, passagesOverride) {
  const passages = passagesOverride || findPassages(doc, questions, { extra: extra || "", maxChars: wide ? 17000 : 11000, maxChunks: wide ? 14 : 9 });
  const extracts = passages.map(function (p, i) { return "[" + (i + 1) + "] " + p.text; }).join("\n\n");
  const out = await runWithFallback({
    systemText: SOLVE_PROMPT,
    parts: [{ text: 'Extracts from the course material:\n"""\n' + (extracts || "(nothing matched)") + '\n"""\n\nQuestions:\n' + askedText(questions) }],
    schema: SOLVE_SCHEMA, temperature: 0.1
  });
  const flat = function (t) { return String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim(); };
  // the quote counts when it is in the extract, ignoring punctuation and spacing, or when almost all its words are there
  const quoteIn = function (text, quote) {
    const t = flat(text), q = flat(quote);
    if (!q) return false;
    if (t.includes(q)) return true;
    const words = q.split(" "), set = new Set(t.split(" "));
    return words.length >= 4 && words.filter(function (w) { return set.has(w); }).length / words.length >= 0.85;
  };
  const answers = questions.map(function (q, i) {
    const a = (out.result.answers || [])[i] || {};
    let idx = Number.isInteger(a.optionIndex) ? a.optionIndex : -1;
    if (!q.options.length || idx < 0 || idx >= q.options.length) idx = -1;
    let basis = ["material", "inferred", "general", "uncertain"].includes(a.basis) ? a.basis : "uncertain";
    let confidence = ["high", "medium", "low"].includes(a.confidence) ? a.confidence : "low";
    const quote = String(a.sourceQuote || "").trim();
    let passage = Number.isInteger(a.passage) && a.passage >= 1 && a.passage <= passages.length ? passages[a.passage - 1] : null;
    // the quote must really be in the extract the AI points to (or, failing that, in any extract)
    if (quote && (!passage || !quoteIn(passage.text, quote))) {
      passage = passages.find(function (p) { return quoteIn(p.text, quote); }) || null;
    }
    let verified = Boolean(quote && passage);
    if ((basis === "material" || basis === "inferred") && !verified) {
      basis = "inferred"; if (confidence === "high") confidence = "medium";   // a quote we cannot find is not shown, and certainty goes down
    }
    // "None of the options" only counts when it is backed by evidence
    const chosen = idx >= 0 ? q.options[idx] : "";
    if (/^none of (the )?(above|options|these)/i.test(chosen) && basis !== "material" && basis !== "inferred") { idx = -1; basis = "uncertain"; confidence = "low"; }   // never chosen only because nothing was found
    return {
      question: q.question, options: q.options, optionIndex: idx,
      answer: idx >= 0 ? q.options[idx] : String(a.answer || "").trim(),
      basis: basis, confidence: confidence, reason: String(a.reason || "").trim(),
      sources: [],
      source: verified ? (function () { const at = passage.locate ? passage.locate(quote) : null; return { quote: quote, heading: (at && at.heading) || passage.heading, pdfPage: at ? at.pdfPage : passage.pdfPage, printedPage: at ? at.printedPage : passage.printedPage }; })() : null
    };
  });
  return { answers: answers, model: out.model };
}



/* ---------------------------------------------------------
   MATHS QUESTIONS: worked out step by step, then CHECKED by arithmetic here (not by the AI).
   The AI writes the working and a plain arithmetic expression for its result ("check").
   This code evaluates that expression and compares it with every option.
   --------------------------------------------------------- */
function safeNumber(expr) {
  let t = String(expr || "").toLowerCase()
    .replace(/\u03c0/g, "pi").replace(/[\u2212\u2013\u2014]/g, "-").replace(/\u00d7/g, "*").replace(/\u00f7/g, "/")
    .replace(/(\d),(\d{3})/g, "$1$2").replace(/\s+/g, " ").trim();
  if (!t || t.length > 220) return null;
  t = t.replace(/\^/g, "**");
  t = t.replace(/(\d|\))\s*(pi|sqrt|sin|cos|tan|ln|log|exp|abs|\()/g, "$1*$2").replace(/\bpi\s*(\d|\()/g, "pi*$1").replace(/\)\s*(\d)/g, ")*$1");
  t = t.replace(/\b(pi|sqrt|sin|cos|tan|ln|log|exp|abs)\b/g, function (w) {
    return { pi: "Math.PI", sqrt: "Math.sqrt", sin: "Math.sin", cos: "Math.cos", tan: "Math.tan", ln: "Math.log", log: "Math.log10", exp: "Math.exp", abs: "Math.abs" }[w];
  });
  if (/[^0-9+\-*/().\s]/.test(t.replace(/Math\.(PI|sqrt|sin|cos|tan|log10|log|exp|abs)/g, ""))) return null;   // anything else (letters, words) = not a plain number
  try {
    const v = Function('"use strict"; return (' + t + ");")();
    return typeof v === "number" && isFinite(v) ? v : null;
  } catch (e) { return null; }
}
function sameNumber(a, b, optionText) {
  const dec = (/[.](\d+)/.exec(String(optionText || "")) || [0, ""])[1].length;
  const tol = dec ? 0.5 * Math.pow(10, -dec) + 1e-9 : 1e-6 * Math.max(1, Math.abs(b));
  return Math.abs(a - b) <= tol;
}
function niceNumber(v) { return Math.abs(v) >= 1e6 || (Math.abs(v) < 1e-4 && v !== 0) ? v.toExponential(4) : String(Math.round(v * 1e6) / 1e6); }

const MATHS_SCHEMA = {
  type: "OBJECT",
  properties: {
    answers: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          working:     { type: "ARRAY", items: { type: "STRING" } },
          resultText:  { type: "STRING" },
          check:       { type: "STRING" },
          optionIndex: { type: "INTEGER" },
          confidence:  { type: "STRING", enum: ["high", "medium", "low"] },
          reason:      { type: "STRING" }
        },
        required: ["working", "resultText", "check", "optionIndex", "confidence", "reason"]
      }
    }
  },
  required: ["answers"]
};
const MATHS_PROMPT = `
You solve calculation questions (calculus, algebra, physics, chemistry, statistics) for a university student. Work like a good lecturer and be exact.
For EVERY question:
- working: 3 to 8 short lines, each one plain text step (use ^ for powers, sqrt(), pi, / for fractions, no LaTeX). Show the formula or rule used, the substitution, the simplification and the final value. Follow the method in the extracts if they show one.
- resultText: your final result in plain text (for example "24pi/5", "3", "-cos x + C").
- check: ONE arithmetic expression, using only numbers, + - * / ^ ( ) and pi, sqrt(), sin(), cos(), tan(), ln(), exp(), that gives the numeric value of your final result (for example "pi*(9/5+2+1)" or "2^2-1^2"). If the result is not a single number (it has x, C or words), write "".
- optionIndex: for multiple-choice, the position (starting at 0) of the option EQUAL to your result (equivalent forms count: 0.5 = 1/2, 2pi = 6.28...). If two options are identical, choose the first. If NO option equals your result, do not force one: pick the option you would get from the most likely small slip by the question writer (for example leaving out pi, or not squaring) only when exactly one option clearly fits that slip, otherwise -1; then say plainly in reason that your working gives a different value. Not multiple-choice: -1.
- reason: one plain sentence naming the method, and (only if relevant) the mismatch.
- confidence: "high" only when each step is routine and you checked it twice.
One entry per question, in the same order.
`;

async function solveMaths(doc, questions) {
  const passages = findPassages(doc, questions, { extra: "", maxChars: 5000, maxChunks: 4 });
  const extracts = passages.map(function (p, i) { return "[" + (i + 1) + "] " + p.text; }).join("\n\n");
  const out = await runWithFallback({
    systemText: MATHS_PROMPT,
    parts: [{ text: 'Extracts from the course material (formulas written as pictures may be missing, so rely on your own knowledge for them):\n"""\n' + (extracts || "(nothing matched)") + '\n"""\n\nQuestions:\n' + askedText(questions) }],
    schema: MATHS_SCHEMA, temperature: 0
  });
  const answers = questions.map(function (q, i) {
    const a = (out.result.answers || [])[i] || {};
    const working = (Array.isArray(a.working) ? a.working : []).map(function (l) { return String(l).trim(); }).filter(Boolean).slice(0, 10);
    let idx = Number.isInteger(a.optionIndex) && a.optionIndex >= 0 && a.optionIndex < q.options.length ? a.optionIndex : -1;
    let confidence = ["high", "medium", "low"].includes(a.confidence) ? a.confidence : "medium";
    let reason = String(a.reason || "").trim();
    const value = safeNumber(a.check);
    if (q.options.length) {
      if (value !== null) {
        const optVals = q.options.map(safeNumber);
        const hit = q.options.findIndex(function (o, k) { return optVals[k] !== null && sameNumber(value, optVals[k], o); });
        if (hit >= 0) {
          if (hit !== idx) reason = (reason ? reason + " " : "") + "(Matched to the option equal to the working.)";
          idx = hit; confidence = confidence === "low" ? "medium" : "high";
        } else {
          confidence = "low";
          reason = "The working gives " + niceNumber(value) + (a.resultText ? " (" + String(a.resultText).trim() + ")" : "") + ", which is not one of the options." + (idx >= 0 ? " The option shown is the most likely intended answer." : "") + (reason ? " " + reason : "");
        }
      } else if (confidence === "high") confidence = "medium";       // cannot be double-checked by arithmetic
    } else if (value === null && confidence === "high") confidence = "medium";
    return {
      question: q.question, options: q.options, optionIndex: idx,
      answer: idx >= 0 ? q.options[idx] : String(a.resultText || "").trim(),
      basis: "worked", confidence: confidence, reason: reason, working: working,
      verified: value !== null, sources: [], source: null
    };
  });
  return { answers: answers, model: out.model };
}

// Questions the course material did not answer are checked on the web (Google Search through Gemini).
// If the web gives a clear answer it is used and the sources are shown; if not, the earlier answer stays.
const WEB_PROMPT = "You check answers to study questions using Google Search. For EACH question use search to find the correct answer from reliable sources (university pages, textbooks, documentation). " +
  "Reply with exactly one line per question, in order, in this form:\n<number>. <letter, or a short answer if there are no options> | <one sentence reason>\n" +
  "If reliable sources do not give a clear answer for a question, write: <number>. UNSURE | <why>. Write nothing else.";

async function webCheck(questions) {
  const sources = [];
  const out = await runWithFallback({
    systemText: WEB_PROMPT,
    parts: [{ text: askedText(questions) }],
    tools: [{ google_search: {} }], temperature: 0.1,
    onSources: function (list) { list.forEach(function (x) { if (x.url && !sources.some(function (y) { return y.url === x.url; })) sources.push(x); }); }
  });
  const lines = String(out.result || "").split("\n");
  const results = questions.map(function (q, i) {
    const line = lines.find(function (l) { return new RegExp("^\\s*" + (i + 1) + "[.)]").test(l); });
    if (!line) return null;
    const body = line.replace(/^\s*\d+[.)]\s*/, "");
    const bar = body.indexOf("|");
    const head = (bar >= 0 ? body.slice(0, bar) : body).trim(), reason = bar >= 0 ? body.slice(bar + 1).trim() : "";
    if (/^unsure/i.test(head)) return { unsure: true };
    if (q.options.length) {
      const m = /^\(?([A-F])\b/i.exec(head);
      if (!m) return null;
      const idx = "ABCDEF".indexOf(m[1].toUpperCase());
      return idx >= 0 && idx < q.options.length ? { idx: idx, reason: reason } : null;
    }
    return { text: head, reason: reason };
  });
  return { results: results, sources: sources.slice(0, 4) };
}

app.post("/api/solve", async function (req, res) {
  if (!(await takeQuota(req, res, "solve"))) return;
  try {
    const doc = await loadDoc(req.body.docId);
    if (!doc) return res.status(404).json({ error: "Choose one of your courses first." });

    let questions = [];
    const typed = String(req.body.text || "").trim().slice(0, 3000);
    const images = (Array.isArray(req.body.images) ? req.body.images : (req.body.image ? [req.body.image] : [])).slice(0, MAX_SOLVE_IMAGES);

    if (images.length) {
      const parts = [{ text: "Read the questions on these " + images.length + " screenshot(s)." }];
      for (const image of images) {
        if (!image || typeof image.data !== "string" || !/^image\/(png|jpeg|webp)$/.test(String(image.mimeType))) return res.status(400).json({ error: "Please send PNG, JPG or WEBP screenshots." });
        if (image.data.length > 6 * 1024 * 1024) return res.status(400).json({ error: "A screenshot is too big." });
        parts.push({ inlineData: { mimeType: image.mimeType, data: image.data } });
      }
      const read = await runWithFallback({ systemText: READ_SHOT_PROMPT, parts: parts, schema: READ_SHOT_SCHEMA, temperature: 0.1 });
      questions = (read.result.questions || []).map(function (q) {
        return { question: String(q.question || "").trim(), options: (q.options || []).map(function (o) { return String(o).trim(); }).filter(Boolean).slice(0, 6), isCalc: q.isCalc === true };
      }).filter(function (q) { return q.question; });
    } else if (typed) {
      questions = [{ question: typed, options: [], isCalc: /integral|derivative|differentiat|integrat|evaluate|calculate|simplify|solve|[0-9]\s*[-+*/^=]\s*[0-9a-z(]/i.test(typed) }];
    }
    questions = questions.slice(0, MAX_SOLVE_QUESTIONS);
    if (!questions.length) return res.status(400).json({ error: images.length ? "I could not read a question on the screenshot(s). Try a clearer one." : "Send a question first." });

    // The questions may belong to another of the student's courses (the most common cause of "not in your material").
    // Compare how well each course matches (free, no AI); if another one clearly fits better, use it and say so.
    let chosen = doc, switchedFrom = "";
    const others = (Array.isArray(req.body.others) ? req.body.others : []).filter(function (id) { return id && id !== doc.id; }).slice(0, 8);
    if (others.length) {
      const own = matchScore(doc, questions);
      let best = null, bestScore = 0;
      for (const id of others) {
        try {
          const other = await loadDoc(id);
          if (!other) continue;
          const sc = matchScore(other, questions);
          if (sc > bestScore) { bestScore = sc; best = other; }
        } catch (e) { /* skip a course that cannot be opened */ }
      }
      if (best && bestScore >= own * 1.4 && bestScore > 20) { switchedFrom = doc.courseTitle || doc.name; chosen = best; }
    }

    let answers = [], model = "";
    for (let from = 0; from < questions.length; from += SOLVE_GROUP) {
      const group = questions.slice(from, from + SOLVE_GROUP);
      const calcIdx = [], textIdx = [];
      group.forEach(function (q, i) { (q.isCalc ? calcIdx : textIdx).push(i); });
      const first = { answers: new Array(group.length), model: "" };
      if (textIdx.length) {
        const t = await solveGroup(chosen, textIdx.map(function (i) { return group[i]; }), "", false);
        t.answers.forEach(function (a, k) { first.answers[textIdx[k]] = a; });
        first.model = t.model;
      }
      if (calcIdx.length) {
        try {
          const m = await solveMaths(chosen, calcIdx.map(function (i) { return group[i]; }));
          m.answers.forEach(function (a, k) { first.answers[calcIdx[k]] = a; });
          first.model = first.model || m.model;
        } catch (e) {
          console.error("Maths solve failed, using the normal solver:", describe(e));
          const t = await solveGroup(chosen, calcIdx.map(function (i) { return group[i]; }), "", false);
          t.answers.forEach(function (a, k) { first.answers[calcIdx[k]] = a; });
          first.model = first.model || t.model;
        }
      }
      model = first.model || model;
      answers = answers.concat(first.answers);
    }

    // SECOND LOOK: questions still "not in the material" get the WHOLE course (or a much wider search when it is too long),
    // so definitions, tables and examples can be connected. One request for up to 6 questions.
    const unresolved = [];
    answers.forEach(function (a, i) { if (a.basis === "general" || a.basis === "uncertain") unresolved.push(i); });
    if (unresolved.length) {
      try {
        const whole = wholeDoc(chosen, WHOLE_COURSE_CHARS);
        for (let from = 0; from < unresolved.length; from += 6) {
          const ids = unresolved.slice(from, from + 6);
          const qs = ids.map(function (i) { return questions[i]; });
          const again = await solveGroup(chosen, qs, "", true, whole || findPassages(chosen, qs, { maxChars: 60000, maxChunks: 40 }));
          ids.forEach(function (i, k) {
            const n = again.answers[k];
            // a better answer only counts when it is backed by a quote that was found in the course
            if (n && (n.basis === "material" || n.basis === "inferred") && n.source) answers[i] = n;
          });
          model = again.model || model;
        }
        console.log("[solve] second look: " + unresolved.filter(function (i) { return answers[i].basis === "material" || answers[i].basis === "inferred"; }).length + " of " + unresolved.length + " found in the course");
      } catch (e) { console.error("Second look failed:", describe(e)); }
    }

    // still not in the material: check on the web
    const toCheck = [];
    answers.forEach(function (a, i) { if (a.basis === "general" || a.basis === "uncertain") toCheck.push(i); });
    for (let from = 0; from < toCheck.length; from += SOLVE_GROUP) {
      const ids = toCheck.slice(from, from + SOLVE_GROUP);
      try {
        const web = await webCheck(ids.map(function (i) { return questions[i]; }));
        ids.forEach(function (i, k) {
          const w = web.results[k], a = answers[i];
          if (!w || w.unsure) return;
          if (a.options.length) { a.optionIndex = w.idx; a.answer = a.options[w.idx]; }
          else if (w.text) { a.answer = w.text; }
          if (w.reason) a.reason = w.reason;
          a.basis = "web"; a.confidence = "high"; a.sources = web.sources;
        });
      } catch (e) { console.error("Web check failed:", describe(e)); }
    }
    console.log("Solve ready from " + model + " (" + answers.length + " question(s)).");
    res.json({ course: chosen.courseTitle || chosen.name, courseId: chosen.id, switchedFrom: switchedFrom, answers: answers, model: model });
  } catch (error) {
    console.error("Solve failed:", describe(error), error.details || "");
    const friendly = friendlyError(error);
    // show Google's codes (429 = limit used up, 503 = busy, 400 = rejected) so a problem can be told apart at a glance
    const codes = (error.failures || []).map(function (f) { return f.status || f.kind || "?"; });
    res.status(friendly.code).json({ error: friendly.message + (codes.length ? " (Google codes: " + codes.join(", ") + ")" : "") });
  }
});


/* ---------------------------------------------------------
   14c. QUIZ  (POST /api/quiz)
   Makes multiple-choice and true/false questions from the lesson material.
   They are marked in the browser (free, instant). Only making the quiz costs
   one Gemini request. "round" makes a fresh set when the learner retakes it.
   --------------------------------------------------------- */
const QUIZ_SCHEMA = {
  type: "OBJECT",
  properties: {
    questions: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          type:         { type: "STRING", enum: ["mcq", "truefalse"] },
          question:     { type: "STRING" },
          options:      { type: "ARRAY", items: { type: "STRING" } },
          correctIndex: { type: "INTEGER" },
          explanation:  { type: "STRING" },
          topic:        { type: "STRING" }
        },
        required: ["type", "question", "options", "correctIndex", "explanation", "topic"]
      }
    }
  },
  required: ["questions"]
};

const QUIZ_PROMPT = `
You write a short quiz that tests whether a learner understood a lesson.
- Use ONLY the study material given. Never test anything the material does not cover.
- Mix types: "mcq" (exactly 4 options, one correct, the others plausible but clearly wrong) and "truefalse" (options must be exactly ["True","False"]).
- Test understanding (why, how, which, what would happen), not just copying words, but use the material's own key terms and spellings.
- correctIndex is the position (starting at 0) of the correct option.
- explanation: 1 or 2 plain sentences saying why the right answer is right.
- topic: 2 to 5 words naming the idea being tested.
- Questions must be independent of each other and clear on their own.
- Ask about the idea itself, like an exam would. NEVER ask about the document, unit, lesson, page or section ("What does this unit discuss?", "What does the material say about...", "Which topic is covered here?").
- Prefer short, exam-style questions: a definition, naming a term, a type or a feature, who proposed it, which one is the odd one out, what a step or formula is used for.
`;

// Shuffles the options so the right answer is not always in the same place
function shuffleOptions(q) {
  const order = q.options.map(function (o, i) { return i; });
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = order[i]; order[i] = order[j]; order[j] = tmp;
  }
  return {
    options: order.map(function (i) { return q.options[i]; }),
    correctIndex: order.indexOf(q.correctIndex)
  };
}

function cleanQuiz(raw) {
  const out = [];
  (raw.questions || []).forEach(function (q) {
    const options = Array.isArray(q.options) ? q.options.map(function (o) { return String(o).trim(); }).filter(Boolean) : [];
    const question = String(q.question || "").trim();
    if (!question || !Number.isInteger(q.correctIndex)) return;

    if (q.type === "truefalse") {
      if (q.correctIndex !== 0 && q.correctIndex !== 1) return;
      out.push({ type: "truefalse", question: question, options: ["True", "False"], correctIndex: q.correctIndex,
                 explanation: String(q.explanation || ""), topic: String(q.topic || "") });
      return;
    }
    if (options.length < 3 || options.length > 5 || q.correctIndex < 0 || q.correctIndex >= options.length) return;
    const shuffled = shuffleOptions({ options: options, correctIndex: q.correctIndex });
    out.push({ type: "mcq", question: question, options: shuffled.options, correctIndex: shuffled.correctIndex,
               explanation: String(q.explanation || ""), topic: String(q.topic || "") });
  });
  return out;
}



/* ---------------------------------------------------------
   USAGE COUNTER (anonymous)
   POST /api/track  { vid, event, page, device }   sent by track.js on every page (no access code needed,
                                                    so we can count people who open the link but never get in)
   GET  /api/stats?days=14                          for the owner's stats.html page (needs the stats key)
   Stored once per day as "usage-YYYY-MM-DD" in the same store as lessons. No names, emails or phone numbers.
   --------------------------------------------------------- */
const TRACK_EVENTS = new Set(["open", "code_prompt", "code_entered", "upload", "cards_ready", "rate1", "rate2", "rate3", "rate4", "rate5"]);
const usageDays = new Map();          // day -> { data, dirty, timer }

async function usageDay(day) {
  let rec = usageDays.get(day);
  if (rec) return rec;
  const saved = await readCache("usage-" + day);
  rec = { data: saved && saved.visitors ? saved : { day: day, visitors: {} }, dirty: false, timer: null };
  usageDays.set(day, rec);
  if (usageDays.size > 20) usageDays.delete(usageDays.keys().next().value);
  return rec;
}

function usageSaveSoon(day, rec) {
  rec.dirty = true;
  if (rec.timer) return;
  rec.timer = setTimeout(async function () {
    rec.timer = null;
    if (!rec.dirty) return;
    rec.dirty = false;
    try { await writeCache("usage-" + day, rec.data); } catch (error) { console.error("Usage save failed:", describe(error)); }
  }, 8000);
}

app.post("/api/track", async function (req, res) {
  res.json({ ok: true });                          // answer at once, the counting happens after
  try {
    const vid = String(req.body.vid || "");
    const event = String(req.body.event || "");
    const page = String(req.body.page || "").replace(/[^a-z.]/gi, "").slice(0, 30) || "home";
    if (!/^[a-f0-9]{16}$/.test(vid) || !TRACK_EVENTS.has(event)) return;
    const day = new Date().toISOString().slice(0, 10);
    const rec = await usageDay(day);
    const visitors = rec.data.visitors;
    if (!visitors[vid] && Object.keys(visitors).length >= 3000) return;
    const now = new Date().toISOString();
    const v = visitors[vid] || (visitors[vid] = { first: now, last: now, device: "", events: {}, pages: {}, n: 0 });
    if (v.n >= 400) return;                         // one browser cannot flood the numbers
    v.n++;
    v.last = now;
    v.device = req.body.device === "phone" ? "phone" : "desktop";
    v.events[event] = (v.events[event] || 0) + 1;
    if (event === "open") v.pages[page] = (v.pages[page] || 0) + 1;
    usageSaveSoon(day, rec);
  } catch (error) {
    console.error("Track failed:", describe(error));
  }
});

app.get("/api/stats", async function (req, res) {
  const KEY = (process.env.STATS_KEY || ACCESS_CODE || "").trim();
  if (!KEY) return res.status(401).json({ error: "Set STATS_KEY on Render first." });
  if (KEY) {
    const given = Buffer.from(String(req.get("x-stats-key") || ""));
    const wanted = Buffer.from(KEY);
    if (given.length !== wanted.length || !crypto.timingSafeEqual(given, wanted)) {
      return res.status(401).json({ error: "Wrong stats key." });
    }
  }
  const days = Math.min(Math.max(Number(req.query.days) || 14, 1), 60);
  const out = [];
  const budget = budgetSummary();
  for (let i = 0; i < days; i++) {
    const day = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
    const rec = await usageDay(day);
    const list = Object.keys(rec.data.visitors).map(function (id) {
      const v = rec.data.visitors[id];
      return { id: id.slice(0, 4), first: v.first, last: v.last, device: v.device, events: v.events, pages: v.pages };
    }).sort(function (a, b) { return a.last < b.last ? 1 : -1; });
    const totals = {};
    list.forEach(function (v) { Object.keys(v.events).forEach(function (e) { totals[e] = (totals[e] || 0) + 1; }); });   // people who did each thing
    out.push({ day: day, visitors: list.length, people: totals, list: list });
  }
  let accounts = null;
  try { accounts = await accountSummary(days); } catch (e) { accounts = { error: "Could not read accounts: " + String(e.message || e).slice(0, 120) }; }
  res.json({ days: out, budget: budget, accounts: accounts });
});

// Accounts + daily use for the owner dashboard (cached one minute). Emails are masked.
let accountCache = { at: 0, days: 0, data: null };
function maskEmail(e) { const p = String(e || "").split("@"); return p[0] ? p[0].slice(0, 2) + "***@" + (p[1] || "") : "(none)"; }
async function accountSummary(days) {
  if (accountCache.data && accountCache.days === days && Date.now() - accountCache.at < 60000) return accountCache.data;
  const raw = await store.accountStats(days);
  if (!raw) return null;
  const dayOf = function (iso) { return new Date(new Date(iso).getTime() + 3600000).toISOString().slice(0, 10); };   // Nigeria day
  const today = dayOf(new Date().toISOString());
  const perDay = {};
  function bucket(d) { return perDay[d] || (perDay[d] = { day: d, signups: 0, trials: 0, active: new Set(), features: {} }); }
  raw.users.forEach(function (u) { if (u.created) bucket(dayOf(u.created)).signups++; });
  raw.trials.forEach(function (t) { bucket(dayOf(t.started_at)).trials++; });
  const todayUsers = {};
  raw.usage.forEach(function (r) {
    const b = bucket(r.day); b.active.add(r.user_id);
    b.features[r.feature] = (b.features[r.feature] || 0) + (Number(r.count) || 0);
    if (r.day === today) { const t = todayUsers[r.user_id] || (todayUsers[r.user_id] = { total: 0, features: {} }); t.total += r.count; t.features[r.feature] = r.count; }
  });
  const byId = {}; raw.users.forEach(function (u) { byId[u.id] = u; });
  const list = Object.keys(perDay).sort().reverse().slice(0, days).map(function (d) {
    const b = perDay[d]; return { day: d, signups: b.signups, trials: b.trials, active: b.active.size, features: b.features };
  });
  const top = Object.keys(todayUsers).sort(function (a, b) { return todayUsers[b].total - todayUsers[a].total; }).slice(0, 15).map(function (id) {
    const u = byId[id] || {}; return { who: maskEmail(u.email), provider: u.provider || "?", total: todayUsers[id].total, features: todayUsers[id].features };
  });
  const week = Date.now() - 7 * 86400000;
  const data = {
    total: raw.users.length,
    google: raw.users.filter(function (u) { return u.provider === "google"; }).length,
    email: raw.users.filter(function (u) { return u.provider !== "google"; }).length,
    new7d: raw.users.filter(function (u) { return Date.parse(u.created) >= week; }).length,
    active7d: raw.users.filter(function (u) { return Date.parse(u.last) >= week; }).length,
    today: today, days: list, top: top
  };
  accountCache = { at: Date.now(), days: days, data: data };
  return data;
}

/* ---------------------------------------------------------
   14d. EXAM CARDS  (POST /api/cards)
   Fill-in-the-blank cards: ONE sentence copied word for word from the course, ONE key word hidden.
   The AI only picks sentence + answer. The CODE then checks that the sentence really appears in the
   course text and that the answer is inside it, and builds the blank itself, so a card can never
   carry a made-up sentence or a wrong answer.
   --------------------------------------------------------- */
const CARDS_SCHEMA = {
  type: "OBJECT",
  properties: {
    cards: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          sentence: { type: "STRING" },
          answer:   { type: "STRING" },
          topic:    { type: "STRING" },
          examScore:{ type: "INTEGER" },
          standalone:{ type: "BOOLEAN" }
        },
        required: ["sentence", "answer", "topic", "examScore", "standalone"]
      }
    }
  },
  required: ["cards"]
};

const CARDS_PROMPT = `
You make exam revision cards that look EXACTLY like real NOUN past-exam questions. Real NOUN exam questions (we studied 800+ of them) look like this:
- They are SHORT: usually 8 to 16 words, one single fact per question.
- About 90% are fill-in-the-blank: one blank hides one technical term. Typical shapes: "X is called ______.", "______ is the process of ...", "The ______ is used to ...", "... was proposed by ______.", "The two types of X are Y and ______."
- The answer is almost always ONE word (58%) or TWO words (21%): a technical term, a name, a type or a category. Rarely a number, almost never a long phrase.
- They test definitions and names ("is called", "is known as", "refers to"), types and categories, functions and purposes, features and characteristics, parts of something, who proposed or discovered something, and the "odd one out" among a group.
- They never test vague opinions, examples from daily life, introductions or anything that needs the sentence before it.

Your job: from the study material, pick the sentences an examiner would turn into such a question.
- Each card is ONE complete sentence copied EXACTLY, word for word, from the study material. Do not rewrite, shorten, join or fix it.
- ONLY pick sentences that state: a definition, a purpose or function, a characteristic or feature, a type or category, a list item with its lead-in, a step, an advantage or disadvantage, a law or formula in words, or a named person/term with its meaning.
- NEVER pick: introductions, "in this module/unit you will...", objectives, outlines of topics, examples, everyday illustrations, opinions, vague or filler sentences (for example about accuracy, reliability or consistency), questions, headings, references.
- "answer" is the ONE key term that the exam question would hide: the technical term, name, type or defining word (ONE word whenever possible, at most three). The hidden answer must make a real exam question that has one clear correct answer. Never hide a generic word such as module, unit, topic, following, system, concept, thing, way, use, it. Copy it exactly as written in the sentence.
- examScore: 1 to 5, how likely this exact fact is to appear in an exam (5 = a definition, a name or a key list item). Give 4 or 5 only to real exam facts.
- Prefer SHORT sentences, 8 to 20 words (never more than about 28). If a sentence runs on with examples ("e.g.", "such as", "for example"), copy only the first part, up to the point where the main statement is complete, and stop there. The cut part must still be a complete, meaningful sentence in the course's own words.
- Prefer definitions where the term itself is hidden ("______ is the process of ...") and "is called / is known as ______" style statements.
- Every sentence must make sense ON ITS OWN, without the sentences before or after it. Never pick a sentence that starts with or depends on "It", "This", "These", "They", "Such", "He", "She", "Another", "However", "Also", "Thus", "Therefore", "Hence", or that points to "above", "below", "the following", "the example", "the figure" or "the table". Never pick a fragment, a list item without its lead-in, or a question.
- Never include "the", "a" or "an" inside "answer": leave those words in the sentence.
- Spread the cards across the whole material. Never use the same sentence twice. Never pick a sentence where the answer appears twice.
- topic: 2 to 5 words naming the idea.
- standalone: set true ONLY if a student who has never seen the course could read the sentence with the blank and know exactly what is being asked, and the answer is the one correct term. If the subject of the sentence is not named (for example "The atom then becomes a ____", "Mathematically it is expressed as ____", "The problem can be solved using the ____"), set false.
- SKIP completely: sentences that contain formulas, equations, variables or symbols (x, y, q1, E, ε, =, Vm-1), numbered references ("equation 3.7", "property IV", "step 2", "theorem 3"), worked examples, or anything copied from a figure, graph or table. If the text looks garbled or has missing symbols, skip it.
- Every answer in the set must be different. Never give two cards the same answer.
- The answer must be a real term (noun or short noun phrase) that the sentence defines or names, never a direction, a sign, a letter, a number or a vague phrase such as "same direction", "units of E", "towards west".
- Quality beats quantity: if the material has fewer good facts, return fewer cards.
`;

function cardNorm(text) {
  return String(text || "")
    .replace(/[‘’‛]/g, "'").replace(/[“”]/g, '"')
    .replace(/[–—]/g, "-").replace(/\s+/g, " ").trim().toLowerCase();
}

const CARD_BAD_ANSWERS = new Set(["module","unit","topic","topics","following","system","systems","concept","thing","things","way","use","it","this","that","these","those","one","two","three","also","its","their","is","are","the","a","an","and","or","of","to","in","on","for","with","by","as","can","may","will","be","used","such","other","some","all","any","many","most","each","every","more","very","high","low","good","new","different","important","various","different","called","known"]);
const CARD_BAD_SENTENCE = /\b(in this (module|unit|course)|you will (cover|learn|be able)|we will|this (module|unit) (will|is about|covers)|at the end of this|learning outcome|objectives?|reference)/i;

// sentences that lean on a missing earlier sentence or on a figure/list, so they cannot stand alone
const CARD_DEPENDENT = /^\W*(it|its|this|that|these|those|they|them|their|such|he|she|another|other|however|also|thus|therefore|hence|moreover|furthermore|but|and|so|then|here|there|both|either|neither|each of|one of)\b|\b(above|below|following|preceding|previous(ly)? (stated|mentioned)|as shown|figure|fig\.|table \d|example \d|see (the )?(figure|table|section))\b|\?\s*$/i;

// formulas, symbols, numbered references and garbled text cannot make a fair exam question
const CARD_MATHY = /[=\\^<>\u2211\u222B\u221A\u03B5\u03C0]|\b[A-Za-z]\d\b|\b(equation|eqn?\.?|property|theorem|step|rule|formula|law|lemma|definition|section|chapter|page)\s+(\d|[ivx]+\b)|\b[B-HJ-Zb-z]\b|\s[.,;]\S|\.[A-Z][a-z]|\bof\s+as\b/;
// openers that need an earlier sentence to make sense
const CARD_OPENER = /^\W*(mathematically|in (other|the other) words|in this case|in that case|for (example|instance)|note that|notice that|you should|you can|you will|we can|we have|let us|let |suppose|where|which|when (this|it)|if (this|it)|as a result|in (addition|summary|conclusion)|on the other hand|similarly|likewise|consequently|accordingly|in fact|the (problem|solution|answer|result|value|figure|equation|diagram|graph)\b)/i;
const CARD_BAD_START_ANSWER = /^(of|to|in|on|at|by|for|with|from|towards?|units? of|same|opposite|neutral|positive|negative|zero|equal)\b/i;

function cleanCards(raw, sourceText) {
  const usedAnswers = new Set();
  const source = cardNorm(sourceText);
  const seen = new Set();
  const out = [];
  (raw.cards || []).forEach(function (c) {
    const sentence = String(c.sentence || "").replace(/\s+/g, " ").trim();
    const answer = String(c.answer || "").replace(/\s+/g, " ").trim().replace(/^[\s.,;:]+|[\s.,;:]+$/g, "").replace(/^(the|a|an)\s+/i, "");
    if (!sentence || !answer || sentence.length < 25 || sentence.length > 190) return;      // real exam questions are short
    if (answer.split(" ").length > 3 || answer.length > 32 || answer.length < 3) return;      // real exam answers are 1 to 2 words (79%)
    if (CARD_BAD_ANSWERS.has(answer.toLowerCase()) || CARD_BAD_SENTENCE.test(sentence) || CARD_DEPENDENT.test(sentence)) return;
    if (c.standalone !== true) return;                                   // the AI itself said it is not self-contained
    if (CARD_MATHY.test(sentence) || CARD_OPENER.test(sentence)) return; // symbols, numbered references, "then/where/notice" openers
    if (CARD_BAD_START_ANSWER.test(answer) || /\d/.test(answer) || /\b[A-Za-z]\b/.test(answer.replace(/^[A-Za-z]$/, ""))) return;
    const aw = answer.toLowerCase().split(" ");
    if (new Set(aw).size !== aw.length) return;                          // "farm management farm"
    const akey = aw.join(" ").replace(/(es|s)$/, "");
    if (usedAnswers.has(akey)) return;                                   // one card per answer
    if (sentence.split(" ").length < 7) return;                          // too short to be a fair question
    if (!/[.!:)]["')]?$/.test(sentence)) return;                       // a cut-off sentence has no proper ending
    if (Number(c.examScore) < 4) return;
    if (!source.includes(cardNorm(sentence))) return;                    // must be the course's own words
    const lower = sentence.toLowerCase();
    const at = lower.indexOf(answer.toLowerCase());
    if (at < 0) return;
    if (lower.indexOf(answer.toLowerCase(), at + 1) >= 0) return;        // answer must appear only once
    const key = cardNorm(sentence);
    if (seen.has(key)) return;
    seen.add(key);
    usedAnswers.add(akey);
    const exact = sentence.slice(at, at + answer.length);                // the course's own capitals
    out.push({
      blank: sentence.slice(0, at) + "_____" + sentence.slice(at + answer.length),
      answer: exact,
      sentence: sentence,
      topic: String(c.topic || "").slice(0, 60)
    });
  });
  return out;
}


/* ---------- Maths and science cards: formulas, laws, units, worked answers ---------- */
const MATH_SCHEMA = {
  type: "OBJECT",
  properties: { cards: { type: "ARRAY", items: { type: "OBJECT",
    properties: {
      question: { type: "STRING" }, answer: { type: "STRING" }, kind: { type: "STRING" },
      evidence: { type: "STRING" }, topic: { type: "STRING" }, examScore: { type: "INTEGER" }, standalone: { type: "BOOLEAN" }
    },
    required: ["question", "answer", "kind", "evidence", "topic", "examScore", "standalone"]
  } } },
  required: ["cards"]
};

const MATH_PROMPT = `
You make exam revision cards for a MATHS or SCIENCE unit, in the style of real NOUN past questions: short, one fact each, one blank "_____", a short answer.
Card kinds (use a good mix):
- "formula": "The formula for the force between two point charges is _____." Answer = the formula in plain text, using the course's own letters, like F = k q1 q2 / r^2.
- "law": "The law that states ... is called _____." Answer = the name.
- "term": "The ______ is the quantity that ..." / "_____ is defined as ..." Answer = the technical term (1 to 3 words).
- "unit": "The SI unit of electric field strength is _____." Answer = the unit.
- "calc": a very short question with all its numbers, taken from a worked example in the material, ending in "= _____" or "is _____", and the final answer with its unit.
Rules:
- Use ONLY facts, formulas, laws, terms, units and worked answers that are in the study material. Never invent or "fix" a formula. If the text has missing or garbled symbols, skip that fact.
- "evidence" = ONE exact sentence or line copied word for word from the study material that proves the card.
- "question" must be complete and understandable ON ITS OWN: it names the subject and contains exactly one "_____". Never refer to "the above", "this equation", "property IV", "equation 3.7", a figure or a table. Never use a letter without saying what it is.
- "answer" is short (a term of 1 to 3 words, a unit, a number with its unit, or a short formula under 40 characters). Never reveal the answer in the question. Every answer must be different.
- examScore 1 to 5: how likely it is in an exam. Give 4 or 5 only to key formulas, laws, definitions and units.
- standalone: true only if a stranger could answer from the question alone.
- topic: 2 to 5 words.
- Quality beats quantity: fewer cards is fine.
`;

function mathSq(t) {
  return String(t || "").toLowerCase().replace(/[²]/g, "2").replace(/[³]/g, "3").replace(/[^a-z0-9]/g, "");
}

function cleanMathCards(raw, sourceText) {
  const source = cardNorm(sourceText);
  const sourceSq = mathSq(sourceText);
  const used = new Set();
  const out = [];
  (raw.cards || []).forEach(function (c) {
    const question = String(c.question || "").replace(/\s+/g, " ").trim();
    const answer = String(c.answer || "").replace(/\s+/g, " ").trim().replace(/^[\s.,;:]+|[\s.,;:]+$/g, "");
    const evidence = String(c.evidence || "").replace(/\s+/g, " ").trim();
    if (c.standalone !== true || Number(c.examScore) < 4) return;
    if (!question || !answer || question.length < 20 || question.length > 230 || answer.length > 40) return;
    if ((question.match(/_{3,}/g) || []).length !== 1) return;
    if (/\b(above|below|following|this equation|this formula|figure|table|fig\.)\b|\b(equation|property|theorem|step)\s+(\d|[ivx]+\b)/i.test(question)) return;
    if (!evidence || !source.includes(cardNorm(evidence))) return;       // proof must be the course's own words
    const aq = mathSq(answer);
    if (aq.length < 1 || !sourceSq.includes(aq)) return;                 // the answer must really be in the course text
    if (mathSq(question).includes(aq) && aq.length > 2) return;          // answer leaked into the question
    if (used.has(aq)) return;
    used.add(aq);
    out.push({
      blank: question.replace(/_{3,}/, "_____"),
      answer: answer,
      sentence: evidence,
      topic: String(c.topic || "").slice(0, 60)
    });
  });
  return out;
}

// maths / physics / chemistry text is full of symbols, so ordinary sentence cards come out broken
function looksMathy(text) {
  const t = String(text || "");
  if (t.length < 200) return false;
  const marks = (t.match(/[=^∑∫√πε²³×]|\b[A-Za-z]\d\b|\b(equation|theorem|formula|derivative|integral|limit)\b/gi) || []).length;
  return marks / (t.length / 1000) >= 4;
}

app.post("/api/cards", async function (req, res) {
  const title = String(req.body.title || "").slice(0, 200);
  const round = Math.max(0, Math.min(Number(req.body.round) || 0, 50));
  let sourceText = "";
  if (req.body.docId) {
    const doc = await loadDoc(req.body.docId);
    const refs = Array.isArray(req.body.sections) ? req.body.sections.slice(0, 80) : [];
    const pieces = [];
    if (doc) {
      refs.forEach(function (ref) {
        const item = doc.items.find(function (i) { return i.id === ref.sectionId; });
        if (!item) return;
        const parts = splitSection(lessonSlice(doc, item, ref.scope));
        pieces.push(parts[Math.min(Math.max(Number(ref.part) || 0, 0), parts.length - 1)]);
      });
      // A module or big unit has many topics: each round looks at the next 6 (wrapping round), so
      // "10 more cards" covers different parts and the same request always gives the same cards.
      const WINDOW = 6;
      let chosen = pieces;
      if (pieces.length > WINDOW) {
        chosen = [];
        const start = (round * WINDOW) % pieces.length;
        for (let k = 0; k < WINDOW; k++) chosen.push(pieces[(start + k) % pieces.length]);
      }
      const each = Math.floor(12000 / Math.max(1, chosen.length));
      sourceText = chosen.map(function (p) { return p.slice(0, each); }).join("\n\n");
    }
  }
  if (sourceText.length < 200) return res.status(400).json({ error: "There is not enough course text to make cards from." });

  const count = Math.min(Math.max(Math.floor(Number(req.body.count)) || 10, 3), 15);
  const avoid = Array.isArray(req.body.avoid) ? req.body.avoid.slice(0, 60).map(function (q) { return String(q).slice(0, 120); }) : [];
  const key = cacheKey(["cards6", title, sourceText, String(count), String(round), avoid.join("|")]);
  const saved = await readCache(key);
  if (saved) return res.json(Object.assign({}, saved, { cached: true }));
  if (!(await takeQuota(req, res, "cards"))) return;

  const prompt =
    "Unit: " + title + "\nMake " + (count + 8) + " cards." +
    (avoid.length ? "\nSentences already used (do NOT use these again):\n- " + avoid.join("\n- ") + "\n" : "") +
    '\n\nStudy material:\n"""\n' + sourceText + '\n"""';

  async function textCards() {
    const out = await runWithFallback({ systemText: CARDS_PROMPT, prefer: "groq", parts: [{ text: prompt }], schema: CARDS_SCHEMA, temperature: 0.3 });
    return { model: out.model, cards: cleanCards(out.result, sourceText) };
  }
  async function mathCards() {
    const out = await runWithFallback({ systemText: MATH_PROMPT, parts: [{ text: prompt }], schema: MATH_SCHEMA, temperature: 0.2 });
    return { model: out.model, cards: cleanMathCards(out.result, sourceText) };
  }

  try {
    const mathy = looksMathy(sourceText);
    let got = await (mathy ? mathCards() : textCards());
    if (got.cards.length < 3) got = await (mathy ? textCards() : mathCards());   // second chance with the other style
    const cards = got.cards.slice(0, count);
    if (cards.length < 3) throw new Error("This part of the course has too few clean facts for cards. Try another topic.");
    const pack = { title: title, cards: cards };
    await writeCache(key, pack);
    console.log("Exam cards ready from " + got.model + " (" + cards.length + " cards, " + (mathy ? "maths" : "text") + " style).");
    res.json(Object.assign({}, pack, { model: got.model, cached: false }));
  } catch (error) {
    console.error("Cards failed:", describe(error), error.details || "");
    const friendly = friendlyError(error);
    res.status(friendly.code).json({ error: friendly.message });
  }
});

/* ---------------------------------------------------------
   14e. METHOD CARDS  (POST /api/methods)
   For maths, physics and other calculation courses: each card is ONE method with
   "use it when", the formula, the steps and a worked example. Worked examples are
   checked by arithmetic here (safeNumber), not trusted from the AI.
   --------------------------------------------------------- */
const METHODS_SCHEMA = {
  type: "OBJECT",
  properties: {
    methods: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          name:      { type: "STRING" },
          whenToUse: { type: "STRING" },
          formula:   { type: "STRING" },
          steps:     { type: "ARRAY", items: { type: "STRING" } },
          example: {
            type: "OBJECT",
            properties: {
              question:   { type: "STRING" },
              working:    { type: "ARRAY", items: { type: "STRING" } },
              resultText: { type: "STRING" },
              check:      { type: "STRING" }
            },
            required: ["question", "working", "resultText", "check"]
          }
        },
        required: ["name", "whenToUse", "formula", "steps", "example"]
      }
    }
  },
  required: ["methods"]
};
const METHODS_PROMPT = `
You make METHOD CARDS for a university student who must SOLVE problems in an exam (maths, physics, chemistry, statistics, accounting calculations).
A method card teaches ONE way of solving a type of problem, so the student knows which method to pick and how to carry it out.
Use ONLY methods that the study material teaches or clearly uses. Skip definitions, history and anything that is not a way of solving a problem. If the material has no calculation methods, return an empty list.
For each method:
- name: short, in the course's own words (for example "Integration by parts", "Volume of revolution about the x-axis").
- whenToUse: one or two plain sentences telling the student how to RECOGNISE a question that needs this method (the clue words or the shape of the problem).
- formula: the key formula or rule in LaTeX between single dollar signs, for example $V=\\pi\\int_a^b y^2\\,dx$. One formula only (or two joined by a comma).
- steps: 3 to 6 short imperative steps in the order to do them. Write any maths in a step between single dollar signs, for example $y^2$.
- example: ONE worked example. Use the material's own solved example when it has one (same numbers); otherwise make a small, simple example. question = the question (maths between dollar signs); working = 3 to 8 lines, each a step in plain text or LaTeX between dollar signs; resultText = the final answer in plain text; check = ONE arithmetic expression (numbers, + - * / ^ ( ), pi, sqrt()) that gives the numeric value of the final answer, or "" if the answer is not a single number. Work the example out carefully and get the arithmetic exactly right.
Make at most 6 cards, the most examinable methods first. Never invent methods the material does not use.
`;

function cleanMethods(result) {
  const list = Array.isArray(result && result.methods) ? result.methods : [];
  const out = [];
  list.forEach(function (m) {
    const name = String(m.name || "").trim(), when = String(m.whenToUse || "").trim();
    const steps = (Array.isArray(m.steps) ? m.steps : []).map(function (x) { return String(x).trim(); }).filter(Boolean).slice(0, 8);
    if (!name || !when || steps.length < 2) return;
    let example = null;
    const e = m.example;
    if (e && String(e.question || "").trim()) {
      const working = (Array.isArray(e.working) ? e.working : []).map(function (x) { return String(x).trim(); }).filter(Boolean).slice(0, 10);
      const resultText = String(e.resultText || "").trim();
      example = { question: String(e.question).trim(), working: working, resultText: resultText };
      // the arithmetic check: if the answer can be computed and does not equal the stated result, the example is dropped
      const computed = safeNumber(e.check), stated = safeNumber(resultText);
      if (computed !== null && stated !== null && !sameNumber(computed, stated, resultText)) example = null;
      if (working.length < 2) example = null;
    }
    out.push({ name: name, whenToUse: when, formula: String(m.formula || "").trim(), steps: steps, example: example });
  });
  return out.slice(0, 6);
}

app.post("/api/methods", async function (req, res) {
  const title = String(req.body.title || "").slice(0, 200);
  const round = Math.max(0, Math.min(Number(req.body.round) || 0, 50));
  let sourceText = "";
  if (req.body.docId) {
    const doc = await loadDoc(req.body.docId);
    const refs = Array.isArray(req.body.sections) ? req.body.sections.slice(0, 80) : [];
    const pieces = [];
    if (doc) {
      refs.forEach(function (ref) {
        const item = doc.items.find(function (i) { return i.id === ref.sectionId; });
        if (!item) return;
        const parts = splitSection(lessonSlice(doc, item, ref.scope));
        pieces.push(parts[Math.min(Math.max(Number(ref.part) || 0, 0), parts.length - 1)]);
      });
      const WINDOW = 6;
      let chosen = pieces;
      if (pieces.length > WINDOW) {
        chosen = [];
        const start = (round * WINDOW) % pieces.length;
        for (let k = 0; k < WINDOW; k++) chosen.push(pieces[(start + k) % pieces.length]);
      }
      const each = Math.floor(14000 / Math.max(1, chosen.length));
      sourceText = chosen.map(function (p) { return p.slice(0, each); }).join("\n\n");
    }
  }
  if (sourceText.length < 200) return res.status(400).json({ error: "There is not enough course text to make method cards from." });

  const key = cacheKey(["methods1", title, sourceText, String(round)]);
  const saved = await readCache(key);
  if (saved) return res.json(Object.assign({}, saved, { cached: true }));
  if (!(await takeQuota(req, res, "methods"))) return;

  try {
    const out = await runWithFallback({
      systemText: METHODS_PROMPT,
      parts: [{ text: "Unit: " + title + '\n\nStudy material (formulas drawn as pictures may be missing, so use your own knowledge for them):\n"""\n' + sourceText + '\n"""' }],
      schema: METHODS_SCHEMA, temperature: 0.2
    });
    const methods = cleanMethods(out.result);
    const pack = { title: title, methods: methods };
    if (methods.length) await writeCache(key, pack);
    console.log("Method cards ready from " + out.model + " (" + methods.length + " cards).");
    res.json(Object.assign({}, pack, { model: out.model, cached: false }));
  } catch (error) {
    console.error("Methods failed:", describe(error), error.details || "");
    const friendly = friendlyError(error);
    res.status(friendly.code).json({ error: friendly.message });
  }
});

app.post("/api/quiz", async function (req, res) {
  const level = String(req.body.level || "University");
  const difficulty = String(req.body.difficulty || "Standard");
  const approach = normApproach(req.body.approach);
  const round = Math.max(0, Math.min(Number(req.body.round) || 0, 50));
  const lessonTitle = String(req.body.lessonTitle || "").slice(0, 200);

  // Best source: the real course text. Otherwise what the lecturer taught.
  let sourceText = "";
  let outcomesText = "";    // what the unit says the learner should achieve: the quiz must cover these
  let practiceText = "";    // self-assessment questions and solutions: the AI may use them as source material
  if (req.body.docId) {
    const doc = await loadDoc(req.body.docId);
    // "sections" = every topic taught so far in this lesson (a unit is several topics in a row)
    const refs = Array.isArray(req.body.sections) && req.body.sections.length
      ? req.body.sections.slice(0, 80)
      : [{ sectionId: req.body.sectionId, part: req.body.part, scope: req.body.scope }];
    const pieces = [];
    let firstItem = null;
    if (doc) {
      refs.forEach(function (ref) {
        const item = doc.items.find(function (i) { return i.id === ref.sectionId; });
        if (!item) return;
        if (!firstItem) firstItem = item;
        const parts = splitSection(lessonSlice(doc, item, ref.scope));
        pieces.push(parts[Math.min(Math.max(Number(ref.part) || 0, 0), parts.length - 1)]);
      });
      // share the room fairly between the topics
      const each = Math.floor(12000 / Math.max(1, pieces.length));
      sourceText = pieces.map(function (p) { return p.slice(0, each); }).join("\n\n");
      // The quiz comes ONLY from the topic(s) just taught. The unit's objectives and assignment are
      // used only when the caller asks for a whole-unit quiz (wholeUnit: true).
      if (firstItem && req.body.wholeUnit === true) {
        outcomesText = specialText(doc, firstItem.ownerId, "outcomes", 1500);
        practiceText = specialText(doc, firstItem.ownerId, "exercise", 3500);
      }
    }
  }
  if (!sourceText) sourceText = String(req.body.lessonText || "").slice(0, 12000);
  if (sourceText.length < 80) return res.status(400).json({ error: "There is not enough lesson text to make a quiz from." });

  let count = sourceText.length < 1500 ? 4 : sourceText.length < 5000 ? 6 : 8;
  // Big quizzes ask for a set size (3 to 15 per request) and send the questions already used, so none repeat
  if (Number(req.body.count) >= 3) count = Math.min(Math.floor(Number(req.body.count)), 15);
  const avoid = Array.isArray(req.body.avoid) ? req.body.avoid.slice(0, 60).map(function (q) { return String(q).slice(0, 140); }) : [];
  const key = cacheKey(["quiz", level, difficulty, approach, String(round), lessonTitle, sourceText, outcomesText, practiceText, String(count), avoid.join("|")]);
  const saved = await readCache(key);
  if (saved) return res.json(Object.assign({}, saved, { cached: true }));
  if (!(await takeQuota(req, res, "quiz"))) return;

  const prompt =
    "Learner level: " + level + "\nDifficulty: " + difficulty + "\nLesson: " + lessonTitle + "\n" +
    "Write " + count + " questions." + (round > 0 ? " This is attempt " + (round + 1) + ": ask DIFFERENT questions from a typical first quiz, covering other details." : "") +
    (avoid.length ? "\nQuestions already asked (do NOT repeat or rephrase any of them):\n- " + avoid.join("\n- ") + "\n" : "") +
    (approach === "exam" || approach === "revision" ? " Exam style: prefer questions on exact definitions, terms and lists in the material." : "") +
    (outcomesText ? '\n\nLearning outcomes of this unit (the quiz must cover them):\n"""\n' + outcomesText + '\n"""' : "") +
    (practiceText ? '\n\nPractice questions and solutions from the material (use them as extra source material; adapt them, do not copy them blindly):\n"""\n' + practiceText + '\n"""' : "") +
    '\n\nStudy material:\n"""\n' + sourceText + '\n"""';

  try {
    const out = await runWithFallback({
      systemText: QUIZ_PROMPT,
      prefer: "groq",
      parts: [{ text: prompt }],
      schema: QUIZ_SCHEMA,
      temperature: 0.7
    });
    const questions = cleanQuiz(out.result);
    if (questions.length < 3) throw new Error("The AI did not produce a usable quiz. Try again.");
    const quiz = { title: lessonTitle, questions: questions };
    await writeCache(key, quiz);
    console.log("Quiz ready from " + out.model + " (" + questions.length + " questions).");
    res.json(Object.assign({}, quiz, { model: out.model, cached: false }));
  } catch (error) {
    console.error("Quiz failed:", describe(error), error.details || "");
    const friendly = friendlyError(error);
    res.status(friendly.code).json({ error: friendly.message });
  }
});


// Tests the Groq key once at start-up (a free "list models" call, no lesson is made) and writes the answer in the log
let groqKeyStatus = GROQ_KEY ? "checking" : "not set";
async function checkGroqKey() {
  if (!GROQ_KEY) return;
  try {
    const response = await fetch(GROQ_URL.replace(/\/chat\/completions\/?$/, "/models"), {
      headers: { "Authorization": "Bearer " + GROQ_KEY },
      signal: AbortSignal.timeout(15000)
    });
    if (response.ok) {
      groqKeyStatus = "ok";
      console.log("[groq] key check: OK (the backup is ready).");
    } else {
      groqKeyStatus = "rejected (HTTP " + response.status + ")";
      console.log("[groq] key check: FAILED with HTTP " + response.status + (response.status === 401 ? " - the key on this server is wrong. Paste a fresh key in Render > Environment > GROQ_API_KEY (no quotes, no spaces)." : "."));
    }
  } catch (error) {
    groqKeyStatus = "could not check";
    console.log("[groq] key check: could not reach Groq (" + error.message + ").");
  }
}

/* ---------------------------------------------------------
   15. START LISTENING
   --------------------------------------------------------- */
store.ensureBucket();
app.listen(PORT, HOST, function () {
  console.log(store.online ? "Storage: Supabase (saved online, survives the server sleeping; accounts ON)" : "Storage: this computer's folders (docs and cache). Add SUPABASE_URL and SUPABASE_SECRET_KEY to use Supabase.");
  console.log("AI Lecturer server running at http://" + HOST + ":" + PORT);
  console.log(ACCESS_CODE ? "Access code is ON (daily limit " + DAILY_LIMIT + " per visitor)." : "Access code is OFF (fine on your own computer).");
  console.log("Models, in order: " + MODEL_LIST.join(" -> ") + (GROQ_KEY ? " -> " + GROQ_MODELS.map(function (m) { return "groq:" + m; }).join(" -> ") + " (last backup)" : "  (no Groq backup: add GROQ_API_KEY to use one)"));
  console.log("Groq goes first for: " + GROQ_FIRST + (GROQ_FIRST === "light" ? " (quizzes, summary cards and questions to the lecturer, unless they are maths)" : ""));
  console.log("Time limit per try: " + TIMEOUT_MS / 1000 + "s, per request: " + TOTAL_MS / 1000 + "s");
  checkGroqKey();
});
