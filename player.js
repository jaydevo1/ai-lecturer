/* =========================================================
   LESSON PLAYER  (version 3: a more reliable voice)

   What this file does:
   1. Loads a lesson (made by the AI, or the sample lesson).
   2. For each segment it shows the board, then SPEAKS the text one
      sentence at a time, then moves on to the next segment.
   3. Handles the buttons: start/pause, back, next, repeat, mute, speed.

   WHY IS THE VOICE CODE SO CAREFUL?
   The browser's built-in voice (speechSynthesis) has several known
   problems. Each trick below fixes one of them:
   - We prefer a LOCAL voice (stored on your computer). Online voices
     are slow to start and sometimes never say "I finished".
   - We speak ONE SENTENCE at a time. Long speeches get cut off in
     Chrome, and Pause/Resume can continue from the same sentence.
   - We keep a reference to the current utterance, otherwise Chrome can
     delete it halfway and the "end" event never arrives.
   - After cancel() we wait 150 ms before speaking again, because Chrome
     sometimes ignores a speak() that comes right after a cancel().
   - Two watchdog timers rescue the lesson if the voice never starts or
     never finishes.
   ========================================================= */


/* ---------------------------------------------------------
   1. GRAB THE ELEMENTS WE NEED FROM THE PAGE
   --------------------------------------------------------- */
const topbarLabelEl   = document.getElementById("topbarLabel");
const lessonTitleEl   = document.getElementById("lessonTitle");
const contentsLinkEl  = document.getElementById("contentsLink");
const progressFillEl  = document.getElementById("progressFill");
const progressTextEl  = document.getElementById("progressText");
const boardContentEl  = document.getElementById("boardContent");
const subtitleEl      = document.getElementById("subtitle");
const statusEl        = document.getElementById("lecturerStatus");
const speakingDotEl   = document.getElementById("speakingDot");
const mouthEl         = document.getElementById("mouth");

// ----- Lecturer portrait (photo tile) -----
// One base photo plus six small variations (mouth shapes and a blink), all made from the SAME picture,
// so the face never shifts. The mouth shape follows the loudness of the voice.
const faceImgEl = document.getElementById("faceImg");
const stageEl   = document.querySelector(".stage");
const FACES = {
  closed: "images/sprites/closed.webp",
  eh:     "images/sprites/eh.webp",
  ah:     "images/sprites/ah.webp",
  oo:     "images/sprites/oo.webp",
  ee:     "images/sprites/ee.webp",
  fv:     "images/sprites/fv.webp",
  blink:  "images/sprites/blink.webp"
};
let currentFace = "closed";

// Load all the pictures now so swapping later is instant (no flicker)
Object.keys(FACES).forEach(function (name) { new Image().src = FACES[name]; });

// If the photo cannot load, show the drawn teacher instead
if (faceImgEl) {
  faceImgEl.addEventListener("error", function () { stageEl.classList.add("no-photo"); });
  // the error may already have happened before this line ran
  if (faceImgEl.complete && faceImgEl.naturalWidth === 0) stageEl.classList.add("no-photo");
}

function setFace(name) {
  if (name === currentFace) return;
  currentFace = name;
  if (faceImgEl) faceImgEl.src = FACES[name];
  boxFace(name);                       // the new waist-up lecturer follows the same mouth shapes
}

// =====================================================================
// THE WAIST-UP LECTURER (rounded box). Made from one base picture, a few short
// video clips (gestures, head turns, glances) and small mouth / blink overlays.
// If anything fails to load, the old round photo tile stays (nothing breaks).
// =====================================================================
// Two sets: the man (images/lecturer/) and the woman (images/lecturer_f/). Each has its own pictures and its own mouth / blink places.
const BOX_SETS = {
  male: { dir: "images/lecturer/", geo: {
    m: { left: 33.924, top: 20.566, w: 30.886, h: 19.245 },       // all mouth shapes share one place
    blink: { left: 30.633, top: 12.736, w: 37.468, h: 12.83 } } },
  female: { dir: "images/lecturer_f/", geo: {m: {left: 38.773, top: 25.174, w: 23.727, h: 12.153}, blink: {left: 38.773, top: 17.795, w: 21.991, h: 5.816}} }
};
let BOX_DIR = BOX_SETS.male.dir;
let BOX_GEO = BOX_SETS.male.geo;
const BOX_GESTURES = ["gA", "gB", "gC"];                       // while he speaks: one hand, two hands, pinch
const BOX_HEADS = ["hl", "hr", "hd"];                          // in pauses: head turns left / right, dips down
const BOX_EYES = ["el", "er", "ed"];                           // quick eye glances
const boxEl = document.getElementById("lecturerBox");
let boxReady = false;          // the base picture loaded
let boxBusy = "";              // "" | "gesture" | "head" (a clip is playing)
let boxClips = {};             // name -> <video>
let boxMouthEl = null, boxBlinkEl = null, boxInnerEl = null;
let boxLastGesture = "", nextGestureAt = 0, nextIdleAt = 0, boxCurrentClip = null;
const boxReduceMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

function boxActive() { return boxReady && stageEl && stageEl.classList.contains("has-box"); }

function boxPosition(el, g) {
  el.style.left = g.left + "%"; el.style.top = g.top + "%";
  el.style.width = g.w + "%"; el.style.height = g.h + "%";
}

// One small video per clip. Each starts and ends exactly on the base picture, so the swap is invisible.
function boxBuildClips() {
  Object.keys(boxClips).forEach(function (n) { try { boxClips[n].pause(); boxClips[n].remove(); } catch (e) {} });
  boxClips = {};
  BOX_GESTURES.concat(BOX_HEADS, BOX_EYES).forEach(function (name) {
    const v = document.createElement("video");
    v.className = "box-clip"; v.muted = true; v.playsInline = true; v.preload = "auto";
    v.setAttribute("muted", ""); v.setAttribute("playsinline", ""); v.disablePictureInPicture = true;
    v.style.visibility = "hidden";
    v.src = BOX_DIR + name + ".mp4";
    v.addEventListener("ended", function () { boxClipDone(name); });
    v.addEventListener("error", function () { boxLog("clip " + name + " failed to load (code " + (v.error && v.error.code) + ")"); delete boxClips[name]; });
    boxClips[name] = v;
    boxInnerEl.insertBefore(v, boxInnerEl.children[1] || null);
  });
}

// Switch between the man and the woman (own pictures, own mouth and blink places)
function boxUseSet(gender) {
  const set = gender === "female" ? BOX_SETS.female : BOX_SETS.male;
  if (set.dir === BOX_DIR) return;
  BOX_DIR = set.dir; BOX_GEO = set.geo;
  if (!boxInnerEl) return;
  boxReady = false; boxRefresh();
  clearTimeout(boxWatchdog);
  boxBusy = ""; boxCurrentClip = null; boxEl.classList.remove("busy-head");
  boxPosition(boxMouthEl, BOX_GEO.m); boxMouthEl.style.visibility = "hidden";
  boxPosition(boxBlinkEl, BOX_GEO.blink); boxBlinkEl.style.visibility = "hidden";
  boxBlinkEl.src = BOX_DIR + "blink.webp";
  ["ah", "eh", "oo", "fv"].forEach(function (x) { new Image().src = BOX_DIR + "m-" + x + ".webp"; });
  boxBuildClips();
  const base = document.getElementById("boxBase");
  base.src = BOX_DIR + "base.webp";           // its "load" event sets boxReady again
}

function boxInit() {
  if (!boxEl) return;
  if (lecturerGender === "female") { BOX_DIR = BOX_SETS.female.dir; BOX_GEO = BOX_SETS.female.geo; document.getElementById("boxBase").src = BOX_DIR + "base.webp"; }
  boxInnerEl = document.getElementById("boxInner");
  const base = document.getElementById("boxBase");
  boxMouthEl = document.createElement("img");
  boxMouthEl.className = "box-mouth"; boxMouthEl.alt = ""; boxPosition(boxMouthEl, BOX_GEO.m); boxMouthEl.style.visibility = "hidden";
  boxBlinkEl = document.createElement("img");
  boxBlinkEl.className = "box-blink"; boxBlinkEl.alt = ""; boxPosition(boxBlinkEl, BOX_GEO.blink); boxBlinkEl.style.visibility = "hidden";
  boxBlinkEl.src = BOX_DIR + "blink.webp";
  ["ah", "eh", "oo", "fv"].forEach(function (s) { new Image().src = BOX_DIR + "m-" + s + ".webp"; });
  boxBuildClips();
  boxInnerEl.appendChild(boxMouthEl);
  boxInnerEl.appendChild(boxBlinkEl);
  base.addEventListener("load", function () { boxReady = true; boxRefresh(); });
  base.addEventListener("error", function () { boxReady = false; boxRefresh(); });
  if (base.complete && base.naturalWidth > 0) { boxReady = true; boxRefresh(); }
}

// Test helper: open the classroom with ?lecdebug=1 to see what the lecturer box is doing (for finding problems on one computer)
if (/[?&]lecdebug=1/.test(location.search)) {
  const dbg = document.createElement("pre");
  dbg.style.cssText = "position:fixed;left:6px;bottom:6px;z-index:99999;margin:0;padding:6px 8px;background:rgba(0,0,0,.8);color:#9f9;font:11px/1.35 monospace;max-width:92vw;white-space:pre-wrap;border-radius:6px;pointer-events:none";
  document.body.appendChild(dbg);
  setInterval(function () {
    const names = Object.keys(boxClips);
    const states = names.map(function (n) { return n + ":" + boxClips[n].readyState; }).join(" ");
    dbg.textContent = "box ready=" + boxReady + " active=" + boxActive() + " busy=" + (boxBusy || "-") + " clip=" + (boxCurrentClip || "-") +
      "\nspeaking=" + speakingNow + " hidden=" + document.hidden + " reduceMotion=" + boxReduceMotion +
      "\nclips(" + names.length + "/9) readyState(4=loaded): " + states + "\n" + boxLogLines.join("\n");
  }, 500);
}

// The box shows for both lecturers; the round tile stays only while the box pictures are not loaded
function boxRefresh() {
  if (!stageEl) return;
  const on = boxReady;
  stageEl.classList.toggle("has-box", on);
  if (boxEl) boxEl.hidden = !on;
}

function boxFace(name) {
  if (!boxActive() || !boxMouthEl) return;
  const s = name === "ee" ? "eh" : name;                       // the wide-teeth shape is not used
  if (s === "ah" || s === "eh" || s === "oo" || s === "fv") {
    boxMouthEl.src = BOX_DIR + "m-" + s + ".webp"; boxMouthEl.style.visibility = "visible";
  } else {
    boxMouthEl.style.visibility = "hidden";
  }
  boxBlinkEl.style.visibility = name === "blink" ? "visible" : "hidden";
}

function boxPlay(name) {
  const v = boxClips[name];
  if (!v || boxBusy || !boxActive()) return false;
  boxBusy = BOX_GESTURES.indexOf(name) >= 0 ? "gesture" : "head";
  boxCurrentClip = name;
  boxEl.classList.toggle("busy-head", boxBusy === "head");       // mouth and blink pictures hide while the head moves
  try { v.currentTime = 0; v.playbackRate = 1; } catch (e) {}
  v.style.visibility = "visible";
  const p = v.play();
  if (p && p.catch) p.catch(function (e) { boxLog("play " + name + " refused: " + (e && e.name)); boxClipDone(name); });
  // safety: if a clip never reports "ended" (slow or blocked video), free him after a few seconds so he never gets stuck
  clearTimeout(boxWatchdog);
  boxWatchdog = setTimeout(function () { if (boxBusy && boxCurrentClip === name) { boxLog("clip " + name + " stuck, reset"); boxClipDone(name); } }, 3000);
  return true;
}
let boxWatchdog = 0;
const boxLogLines = [];
function boxLog(t) { boxLogLines.push(t); if (boxLogLines.length > 6) boxLogLines.shift(); }

function boxClipDone(name) {
  const v = boxClips[name];
  if (v) { v.style.visibility = "hidden"; try { v.pause(); v.currentTime = 0; } catch (e) {} }
  boxBusy = ""; boxCurrentClip = null;
  if (boxEl) boxEl.classList.remove("busy-head");
}

function boxPick(list, avoid) {
  const options = list.filter(function (n) { return n !== avoid && boxClips[n]; });
  return options.length ? options[Math.floor(Math.random() * options.length)] : "";
}

// Called every frame: decides when he gestures (while speaking) or glances and turns (when quiet)
function boxTick(now) {
  if (!boxActive() || boxBusy || document.hidden) return;   // (the Windows "reduce animations" setting is NOT used here: the lecturer is the lesson)
  if (speakingNow) {
    if (nextGestureAt === 0) nextGestureAt = now + 1500;
    if (now >= nextGestureAt) {
      const g = boxPick(BOX_GESTURES, boxLastGesture);
      if (g && boxPlay(g)) boxLastGesture = g;
      nextGestureAt = now + 3500 + Math.random() * 3500;      // not too often, he is calm
    }
  } else {
    if (nextIdleAt === 0) nextIdleAt = now + 4000;
    if (now >= nextIdleAt) {
      // waiting for the learner: only a glance, a head turn or a look down, never a hand gesture
      const pool = Math.random() < 0.5 ? BOX_EYES : BOX_HEADS;
      const n = boxPick(pool, boxCurrentClip);
      if (n) boxPlay(n);
      nextIdleAt = now + 5000 + Math.random() * 6000;
    }
  }
}

// Between two sentences he sometimes turns his head or looks at his notes, never while a clip is already running
let boxPauseTimer = 0;
function boxPause() {
  if (!boxActive()) return;
  clearTimeout(boxPauseTimer);
  if (Math.random() > 0.35) return;
  boxPauseTimer = setTimeout(function () {
    if (speakingNow || boxBusy) return;
    boxPlay(boxPick(BOX_HEADS.concat(BOX_EYES), ""));
  }, 260);
}
function boxResume() {
  clearTimeout(boxPauseTimer);
  // speech started again while his head was turned: finish the move quickly so the mouth can show
  if (boxBusy === "head" && boxCurrentClip && boxClips[boxCurrentClip]) boxClips[boxCurrentClip].playbackRate = 3;
}

// What drives the mouth:
//  - natural voice: the real loudness of the sound (measured with an "analyser")
//  - phone voice: the browser gives no sound to measure, so we make a talking rhythm up
let speakingNow = false;       // true while the lecturer is speaking
let usingCloudAudio = false;   // true while a natural-voice clip is playing
let analyserNode = null, analyserData = null, clipGain = 5;
let mouthLevel = 0, mouthTarget = 0, nextSyllable = 0, syllableCount = 0;
let midPick = 0, wasOpen = false, lastSwap = 0, blinkUntil = 0, nextBlink = 3000;
const MID_SHAPES = ["ee", "oo", "eh", "ee", "fv", "oo"];   // the middle mouth shapes take turns

function measureLevel() {
  analyserNode.getByteTimeDomainData(analyserData);
  let sum = 0;
  for (let i = 0; i < analyserData.length; i++) { const v = (analyserData[i] - 128) / 128; sum += v * v; }
  return Math.min(1, Math.sqrt(sum / analyserData.length) * clipGain);
}

function faceLoop(now) {
  if (speakingNow && usingCloudAudio && analyserNode) {
    mouthTarget = measureLevel();
  } else if (speakingNow) {
    if (now > nextSyllable) {                       // a new mouth size about every 140 to 220 ms, like syllables
      syllableCount++;
      if (syllableCount % (4 + Math.floor(Math.random() * 4)) === 0) { mouthTarget = 0.05; nextSyllable = now + 200 + Math.random() * 150; }
      else { mouthTarget = 0.25 + Math.random() * 0.6; nextSyllable = now + 140 + Math.random() * 80; }
    }
  } else {
    mouthTarget = 0;
  }
  mouthLevel += (mouthTarget - mouthLevel) * (usingCloudAudio ? 0.45 : 0.25);

  const open = mouthLevel > 0.14;
  if (open && !wasOpen) midPick = (midPick + 1) % MID_SHAPES.length;
  wasOpen = open;
  let want = "closed";
  if (mouthLevel > 0.5) want = "ah";
  else if (mouthLevel > 0.3) want = MID_SHAPES[midPick];
  else if (open) want = "eh";
  if (want === "closed") {                          // blink only while the mouth is closed
    if (now > nextBlink) { blinkUntil = now + 140; nextBlink = now + 2500 + Math.random() * 3500; }
    if (now < blinkUntil) want = "blink";
  }
  if (want !== currentFace && (want === "closed" || want === "blink" || now - lastSwap > 110)) { setFace(want); lastSwap = now; }
  if (mouthEl) mouthEl.setAttribute("ry", (3 + mouthLevel * 9).toFixed(1));   // the drawn teacher (backup picture)
  boxTick(now);
  requestAnimationFrame(faceLoop);
}
requestAnimationFrame(faceLoop);

const btnPlay     = document.getElementById("btnPlay");
const btnPrev     = document.getElementById("btnPrev");
const btnNext     = document.getElementById("btnNext");
const btnRepeat   = document.getElementById("btnRepeat");
const btnMute     = document.getElementById("btnMute");
const speedSelect = document.getElementById("speedSelect");
const askForm     = document.getElementById("askForm");
const askInput    = document.getElementById("askInput");
const chips       = document.querySelectorAll(".chip");


/* ---------------------------------------------------------
   2. LESSON STATE
   "State" = everything the player must remember right now.
   --------------------------------------------------------- */
let lesson = null;        // the lesson data
let current = 0;          // index of the segment we are on
let isPlaying = false;    // is the lesson running (true) or paused (false)?
let isMuted = false;
let speechSpeed = 1;      // 1 = normal; the speed dropdown changes this

// The speech of the current segment is cut into sentences ("parts").
let parts = [];           // the sentences of the current segment
let partIndex = 0;        // which sentence we are on

// speakToken is a number that goes up every time we stop or restart the voice.
// Events from an OLD voice run carry an old number, so we can ignore them.
let speakToken = 0;

let startTimer = null;        // waits 150 ms after a cancel
let startCheckTimer = null;   // watchdog 1: did the voice START?
let watchdogTimer = null;     // watchdog 2: did the voice FINISH?
let currentUtterance = null;  // kept so Chrome does not throw it away mid-speech
let chosenVoice = null;

const speechSupported = "speechSynthesis" in window;


/* ---------------------------------------------------------
   3. LOAD THE LESSON
   --------------------------------------------------------- */
async function loadLesson() {
  try {
    // A lesson made by the AI is saved in sessionStorage by the other pages
    let savedLesson = null;
    try {
      savedLesson = sessionStorage.getItem("currentLesson");
    } catch (storageError) {
      savedLesson = null;
    }

    if (savedLesson) {
      lesson = JSON.parse(savedLesson);
      // A saved lesson of a course that was removed, or of an account that logged out, must not open
      if (lesson.docId && await courseIsStale(lesson.docId)) { window.location.replace("generate.html"); return; }
    } else {
      const response = await fetch("lessons/sample.json");
      if (!response.ok) {
        throw new Error("Could not load lessons/sample.json (status " + response.status + ")");
      }
      lesson = await response.json();
    }

    playlist = lesson.playlist || null;     // set by the contents page: the topics of a unit, in order

    // A logged-in learner is greeted by name when a unit begins ("Hi Jay. Welcome to ...")
    const firstName = getLearnerName();
    const startsUnit = playlist && playlist.index === 0 && playlist.entries && playlist.entries[0] &&
      (playlist.entries[0].position === "first" || playlist.entries[0].position === "only");
    if (firstName && startsUnit && !lesson.greeted && lesson.segments && lesson.segments[0]) {
      lesson.segments[0].speech = "Hi " + firstName + ". " + lesson.segments[0].speech;
      lesson.greeted = true;
      try { sessionStorage.setItem("currentLesson", JSON.stringify(lesson)); } catch (storageError) { /* fine */ }
    }
    tagSegments(lesson.segments, 0, lesson.sectionTitle || lesson.title, lesson);
    lessonTitleEl.textContent = lesson.title;
    if (lesson.docName) topbarLabelEl.textContent = lesson.docName;

    // Lessons made from an uploaded document can go back to the contents
    if (lesson.docId) {
      contentsLinkEl.href = "outline.html?doc=" + encodeURIComponent(lesson.docId);
      contentsLinkEl.hidden = false;
    }

    // Contents button: open the contents page right at the topic you are on (module > unit > topic)
    contentsLinkEl.addEventListener("click", function () {
      if (!lesson.docId) return;
      const entry = playlist && playlist.entries ? playlist.entries[playlist.index || 0] : null;
      const at = (entry && entry.sectionId) || lesson.sectionId || "";
      if (at) {
        try { localStorage.setItem("lastTopic:" + lesson.docId, at); } catch (e) { /* fine */ }
        contentsLinkEl.href = "outline.html?doc=" + encodeURIComponent(lesson.docId) + "&at=" + encodeURIComponent(at);
      }
    });
    {
      const e0 = lesson.playlist && lesson.playlist.entries ? lesson.playlist.entries[0] : null;
      const at0 = (e0 && e0.sectionId) || lesson.sectionId || "";
      if (lesson.docId && at0) { try { localStorage.setItem("lastTopic:" + lesson.docId, at0); } catch (e) { /* fine */ } }
    }

    showSegment(0, false);
    setReadyState();

    // Coming from the "Next lesson" button: start straight away
    if (lesson.autoStart) {
      lesson.autoStart = false;
      try { sessionStorage.setItem("currentLesson", JSON.stringify(lesson)); } catch (storageError) { /* fine */ }
      setTimeout(function () { if (!isPlaying && typeof togglePlay === "function") togglePlay(); }, 700);
    }

    if (!speechSupported) {
      statusEl.textContent = "This browser cannot speak. Use Chrome or Edge.";
    }
  } catch (error) {
    console.error(error);
    subtitleEl.textContent = "Sorry, the lesson could not be loaded. Open the project with Live Server.";
  }
}


/* ---------------------------------------------------------
   4. BOARD RENDERING
   We build elements with createElement + textContent (never innerHTML)
   so text from the AI can never inject HTML.
   --------------------------------------------------------- */
function makeEl(tagName, className, text) {
  const element = document.createElement(tagName);
  if (className) element.className = className;
  if (text) element.textContent = text;
  return element;
}

/* ---------------------------------------------------------
   LIVE BOARD: while the lecturer speaks, the points of a list appear one by one and the point
   being spoken is highlighted (like a teacher writing and underlining on the board).
   Each point is matched to the sentence where its key words are first spoken; points that
   are not found are spread evenly. A long list that needs pages keeps the old behaviour.
   --------------------------------------------------------- */
let liveItems = [];
let liveFirst = [];          // liveFirst[i] = the sentence number where point i appears
const LIVE_STOP = new Set(["the","and","for","with","that","this","from","are","was","were","has","have","its","their","them","they","can","may","will","which","into","than","then","also","such","used","use","using","more","most","each","other","some","any","all"]);

function liveWords(text) {
  return String(text || "").toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter(function (w) { return w.length > 3 && !LIVE_STOP.has(w); });
}

function liveBuild(sentences) {
  const n = sentences.length;
  const lowered = sentences.map(function (t) { return " " + liveWords(t).join(" ") + " "; });
  const found = [];
  let from = 0;
  liveItems.forEach(function (li, i) {
    const keys = liveWords(li.textContent).sort(function (a, b) { return b.length - a.length; }).slice(0, 2);
    let at = -1;
    for (let k = from; k < n && at < 0; k++) {
      if (keys.some(function (w) { return lowered[k].indexOf(" " + w) >= 0; })) at = k;
    }
    if (at >= 0) from = at;
    found.push(at);
  });
  // if the speech names fewer than half of the points, matching is unreliable: spread all points evenly
  if (found.filter(function (a) { return a >= 0; }).length * 2 < liveItems.length) found.fill(-1);
  // points that were never found are spread evenly between the neighbours that were
  liveFirst = found.map(function (at, i) {
    return at >= 0 ? at : Math.min(n - 1, Math.floor((i * n) / Math.max(1, liveItems.length)));
  });
  for (let i = 1; i < liveFirst.length; i++) if (liveFirst[i] < liveFirst[i - 1]) liveFirst[i] = liveFirst[i - 1];
}

function liveShowAll() {
  workingShowAll();
  liveItems.forEach(function (li) { li.classList.remove("pending", "now"); li.style.removeProperty("--d"); });
}

function liveHideAll() {
  workingHide();
  if (!liveItems.length) return;
  liveItems.forEach(function (li) { li.classList.add("pending"); li.classList.remove("now"); });
}

// Called every time a new sentence starts being spoken (k = sentence number, starting at 0)
function liveSync(k) {
  workingSync(k);
  if (!liveItems.length || boardDotsEl.children.length) return;      // nothing to do, or the list is in pages
  if (!liveFirst.length) liveBuild(parts);
  let last = -1;
  liveItems.forEach(function (li, i) { if (liveFirst[i] <= k) last = i; });
  const nowAt = last >= 0 ? liveFirst[last] : -1;
  let newlyShown = 0;
  liveItems.forEach(function (li, i) {
    const shown = liveFirst[i] <= k;
    if (shown && li.classList.contains("pending")) { li.style.setProperty("--d", (newlyShown++ * 0.45) + "s"); }
    li.classList.toggle("pending", !shown);
    li.classList.toggle("now", shown && liveFirst[i] === nowAt);
  });
}

function liveReset(segment) {
  liveItems = [];
  liveFirst = [];
  if (segment.board && segment.board.type === "list") {
    liveItems = Array.from(boardContentEl.querySelectorAll(".board-list li"));
    if (liveItems.length < 2 || liveItems.length > 12) liveItems = [];
  }
}

// If the AI forgot the dollar signs, wrap obvious maths (x^2, lim(x->1), a_1) so it is still drawn as maths
function autoMath(text) {
  const t = String(text || "");
  if (t.indexOf("$") >= 0 || !/[\^_=]|->|\blim\b|\\[a-zA-Z]/.test(t)) return t;
  const w = t.split(/\s+/);
  const isTerm = function (x) { return /[\^_=*\/\\]|->|\d|[()]/.test(x) || /^[A-Za-z]$/.test(x) || /^[+\-<>]+$/.test(x); };
  const isCore = function (x) { return /[\^_=\\]|->/.test(x) || /^(lim|sin|cos|tan|log|ln)\(/i.test(x); };
  const out = [];
  let i = 0;
  while (i < w.length) {
    if (!isCore(w[i])) { out.push(w[i]); i++; continue; }
    const run = [w[i]];
    while (out.length && isTerm(out[out.length - 1])) run.unshift(out.pop());     // "y" in front of "="
    let j = i;
    while (j + 1 < w.length && isTerm(w[j + 1])) { j++; run.push(w[j]); }
    const trail = (/[.,;:]$/.exec(run[run.length - 1]) || [""])[0];
    let expr = run.join(" ").replace(/[.,;:]$/, "").replace(/->/g, "\\to ").replace(/\*/g, "\\times ");
    out.push("$" + expr + "$" + trail);
    i = j + 1;
  }
  return out.join(" ");
}

/* Which line of the working is "now"?  The AI is asked to raise "highlight" by one for each segment, but it often
   forgets (the board then sat on the final answer from the start). So we work it out from the position of this
   segment inside the run of segments that share the same working, and only trust the AI's numbers when they
   really do go up. */
function workingPlan(segment, board) {
  const own = board.items || [];
  if (!own.length) return { items: [], last: -1 };
  const segments = (lesson && lesson.segments) || [];
  let at = segments.indexOf(segment);
  if (at < 0) at = typeof current === "number" ? current : 0;
  const key = function (b) { return String((b && b.heading) || "").toLowerCase().replace(/[^a-z0-9]/g, ""); };
  const same = function (s) { return s && s.board && s.board.type === "working" && key(s.board) === key(board); };
  let first = at, last = at;
  while (first > 0 && same(segments[first - 1])) first--;
  while (last < segments.length - 1 && same(segments[last + 1])) last++;
  const run = last - first + 1, k = at - first;
  const listOf = function (i) { return (segments[i].board.items || []).map(String); };
  const mathOf = function (x) { return String(x).split("|||")[0].replace(/\s+/g, "").replace(/^\$+|\$+$/g, ""); };

  // 1) The AI repeated the SAME full list in every segment: reveal it one line per segment.
  let identical = true;
  for (let i = first; i <= last && identical; i++) if (listOf(i).join("\n") !== own.map(String).join("\n")) identical = false;
  if (identical) {
    let line;
    const marks = [];
    for (let i = first; i <= last; i++) marks.push(segments[i].board.highlight);
    const aiGood = marks.every(function (m, i) { return Number.isInteger(m) && m >= 0 && m < own.length && (i === 0 || m >= marks[i - 1]); }) && new Set(marks).size > 1;
    if (aiGood) line = board.highlight;
    else if (run <= 1) line = own.length - 1;
    else if (run >= own.length) line = Math.min(k, own.length - 1);
    else line = Math.round((k * (own.length - 1)) / (run - 1));
    return { items: own, last: line };
  }

  // 2) Each segment came with its own lines (only the new ones, or a growing list): keep EVERY line written so far,
  //    so the student can scroll back to the beginning of the solution.
  const all = [], seen = {};
  let lastOfNow = -1;
  for (let i = first; i <= at; i++) {
    listOf(i).forEach(function (item) {
      const m = mathOf(item);
      if (!seen.hasOwnProperty(m)) { seen[m] = all.length; all.push(item); }
      if (i === at) lastOfNow = Math.max(lastOfNow, seen[m]);
    });
  }
  return { items: all, last: lastOfNow < 0 ? all.length - 1 : lastOfNow };
}

function renderBoard(segment) {
  const board = segment.board;
  boardContentEl.replaceChildren();

  // Top line: tag on the left, where this part comes from on the right
  const top = makeEl("div", "board-top");
  top.append(makeEl("p", "board-tag", board.tag));

  // Only extra content (the lecturer's own example or analogy) is labelled; the material's own points need no label
  if (segment.source === "added") top.append(makeEl("span", "board-source", "Example / extra"));
  boardContentEl.append(top);

  boardContentEl.append(makeEl("h2", "board-heading", autoMath(board.heading)));

  if (board.type === "title" || board.type === "definition") {
    boardContentEl.append(makeEl("p", "board-text", board.text));
  }

  if (board.type === "diagram") {
    const diagram = makeEl("div", "board-diagram");
    diagram.append(makeEl("div", "node node-root", board.root));

    const branches = makeEl("div", "branches");
    board.children.forEach(function (label, index) {
      const node = makeEl("div", "node", label);
      if (index === board.highlight) node.classList.add("node-active");
      branches.append(node);
    });

    diagram.append(branches);
    boardContentEl.append(diagram);
  }

  if (board.type === "list") {
    const list = makeEl("ul", "board-list");
    board.items.forEach(function (item) {
      list.append(makeEl("li", "", item));
    });
    boardContentEl.append(list);
  }

  // ---- maths, tables, notes and code ----
  if (board.type === "formula") {
    if (board.latex) {
      // KaTeX draws it big and centred ($$ ... $$ is "display" maths)
      boardContentEl.append(makeEl("div", "board-formula", "$$" + board.latex + "$$"));
    }
    if (board.text) boardContentEl.append(makeEl("p", "board-text", board.text));
  }

  if (board.type === "steps") {
    // The same steps stay on the board across segments; "highlight" says which step we are on.
    // Steps after the current one are hidden, so the solution builds up while the lecturer explains.
    const steps = makeEl("ol", "board-steps");
    board.items.forEach(function (item, index) {
      if (board.highlight >= 0 && index > board.highlight) return;
      const li = makeEl("li", index === board.highlight ? "step-now" : "step-done", autoMath(item));
      steps.append(li);
    });
    boardContentEl.append(steps);
  }

  if (board.type === "working") {
    // A real whiteboard solution: one equation per line, written in order as the lecturer explains it.
    // Lines start at the top and fill DOWN. Only when the board is full do the older lines slide up and fade.
    const wrap = makeEl("div", "board-working");
    const plan = workingPlan(segment, board);
    const lastShown = plan.last;
    const stepsAll = plan.items;
    // Which lines are NEW in this part? The student has already seen everything up to the last part's final line.
    // The new ones are written one by one while the lecturer talks (see workingSync), not all at once.
    const prevKey = String(board.heading || "");
    const prevLast = (prevKey === workingKey) ? workingLastShown : -1;
    const freshFrom = prevLast >= lastShown ? lastShown + 1 : prevLast + 1;      // nothing new when going back
    workingRows = [];
    workingFresh = freshFrom;
    workingSettle = null;
    stepsAll.forEach(function (item, index) {
      if (index > lastShown) return;
      const bits = String(item).split("|||");
      const math = bits[0].trim().replace(/^\$+|\$+$/g, "");
      const note = (bits[1] || "").trim();
      const isNow = index === lastShown;
      const isFinal = isNow && index === stepsAll.length - 1 && stepsAll.length > 1 && (!lesson || !lesson.segments || !lesson.segments[lesson.segments.indexOf(segment) + 1] || !lesson.segments[lesson.segments.indexOf(segment) + 1].board || lesson.segments[lesson.segments.indexOf(segment) + 1].board.type !== "working");
      const row = makeEl("div", "w-row" + (isNow ? " now" : "") + (isFinal ? " final" : ""));
      row.append(makeEl("div", "w-math", "$\\displaystyle " + math + "$"));
      if (note) row.append(makeEl("span", "w-note", note));
      row.dataset.final = isFinal ? "1" : "";
      wrap.append(row);
      workingRows.push({ index: index, el: row });
    });
    workingLastShown = lastShown;
    boardContentEl.append(wrap);
    const key = board.heading || "";
    const sameProblem = key === workingKey;
    const before = sameProblem ? workingScroll : 0;
    if (!sameProblem) workingZoom = 1;
    workingKey = key;
    let touched = false;                                          // the student is reading back: leave the board alone
    const stopAuto = function () { touched = true; };
    wrap.addEventListener("wheel", stopAuto, { passive: true });
    wrap.addEventListener("touchstart", stopAuto, { passive: true });
    wrap.addEventListener("pointerdown", stopAuto, { passive: true });
    // A small button for reading back: "Earlier steps" jumps to the first line, "Latest" jumps back down.
    const chip = makeEl("button", "w-jump", "");
    chip.type = "button"; chip.hidden = true;
    const chipUpdate = function () {
      const spare = wrap.classList.contains("has-jump") ? 28 : 0;      // the room we added under the last line for the button
      const room = wrap.scrollHeight - wrap.clientHeight - spare;
      const hiddenAbove = wrap.scrollTop > 6, hiddenBelow = room - wrap.scrollTop > 6;
      chip.hidden = !(hiddenAbove || hiddenBelow);
      wrap.classList.toggle("has-jump", !chip.hidden);                  // extra space under the last line, so the button never covers it
      chip.textContent = hiddenAbove ? "\u2191 Earlier steps" : "\u2193 Latest";
      chip.dataset.dir = hiddenAbove ? "up" : "down";
    };
    chip.addEventListener("click", function () {
      touched = true;                                              // the student is in charge now
      wrap.scrollTo({ top: chip.dataset.dir === "up" ? 0 : wrap.scrollHeight, behavior: "smooth" });
    });
    boardContentEl.append(chip);
    wrap.addEventListener("scroll", function () {                   // fade only the lines that are hidden above
      wrap.classList.toggle("is-full", wrap.scrollTop > 2);
      if (touched) workingScroll = wrap.scrollTop;
      chipUpdate();
    }, { passive: true });
    [300, 800, 1600].forEach(function (ms) { setTimeout(chipUpdate, ms); });
    wrap.style.setProperty("--wz", String(sameProblem ? workingZoom : 1));   // writing size, kept while the same problem goes on
    const settle = function () {
      if (touched) return;
      // Too tall by a little? Write a bit smaller first, so the first line stays on the board. Scroll only if it still does not fit.
      for (const z of [0.92, 0.85, 0.78, 0.7]) {
        if (wrap.scrollHeight - wrap.clientHeight <= 2) break;
        if (z < workingZoom) { workingZoom = z; wrap.style.setProperty("--wz", String(z)); }
      }
      wrap.scrollTop = before;                                   // where the board was a moment ago
      const room = wrap.scrollHeight - wrap.clientHeight;
      if (room > 2) {
        wrap.scrollTo({ top: wrap.scrollHeight, behavior: sameProblem ? "smooth" : "auto" });   // slide up only when full
        workingScroll = wrap.scrollHeight - wrap.clientHeight;
      } else {
        workingScroll = 0;
      }
    };
    workingSettle = function () { settle(); [450, 1200].forEach(function (ms) { setTimeout(settle, ms); }); [500, 1300].forEach(function (ms) { setTimeout(chipUpdate, ms); }); };
    requestAnimationFrame(settle);
    [450, 1200].forEach(function (ms) { setTimeout(settle, ms); });     // KaTeX changes the height when it finishes drawing
  }

  if (board.type === "table") {
    const table = makeEl("table", "board-table");
    if (board.columns && board.columns.length) {
      const head = makeEl("tr", "");
      board.columns.forEach(function (c) { head.append(makeEl("th", "", c)); });
      table.append(head);
    }
    (board.rows || []).forEach(function (row) {
      const tr = makeEl("tr", "");
      row.split("|").forEach(function (cell) { tr.append(makeEl("td", "", cell.trim())); });
      table.append(tr);
    });
    const wrap = makeEl("div", "board-table-wrap");
    wrap.append(table);
    boardContentEl.append(wrap);
  }

  if (board.type === "drawing" && board.svg) {
    // The server already rebuilt this SVG from safe parts only; we check once more before showing it
    const frame = makeEl("div", "board-drawing");
    if (/<script|\son\w+\s*=|javascript:/i.test(board.svg)) {
      frame.textContent = board.text || "";
    } else {
      frame.innerHTML = board.svg;
    }
    boardContentEl.append(frame);
    if (board.text) boardContentEl.append(makeEl("p", "board-caption", board.text));
  }

  if (board.type === "note") {
    boardContentEl.append(makeEl("p", "board-note", board.text));
  }

  if (board.type === "code") {
    boardContentEl.append(makeEl("pre", "board-code", board.text));
  }

  renderMath(boardContentEl);
  liveReset(segment);
  fitBoardSoon(segment);
}

/* ---------------------------------------------------------
   KEEP THE BOARD READABLE WITHOUT SCROLLING
   1) shrink the writing a little, 2) on a wide board put a long list in two ruled columns,
   3) if it is still too long, write it in pages (the board turns the page by itself while the lecturer talks;
   the little dots can be tapped). Only long lists and steps are paged; other boards keep their own scroll.
   --------------------------------------------------------- */
const boardDotsEl = document.getElementById("boardDots");
let pageTimer = 0;
let pageSeq = 0;
let workingKey = "", workingScroll = 0, workingZoom = 1;
let workingRows = [], workingFresh = 0, workingLastShown = -1, workingSettle = null;

// Working board, line by line: the new lines of a part are hidden when the lecturer starts to speak (except the first),
// and written one by one as the sentences go by. So step 4 never shows while he is still on step 1.
function workingHide() {
  workingRows.forEach(function (r) { if (r.index > workingFresh) { r.el.classList.add("pending"); r.el.classList.remove("now", "final"); } });
  workingRows.forEach(function (r) { if (r.index === workingFresh) r.el.classList.remove("now", "final"); });
  const shown = workingRows.filter(function (r) { return !r.el.classList.contains("pending"); });
  if (shown.length) shown[shown.length - 1].el.classList.add("now");
}
function workingShowAll() {
  let changed = false;
  workingRows.forEach(function (r) { if (r.el.classList.contains("pending")) { r.el.classList.remove("pending"); changed = true; } });
  const last = workingRows[workingRows.length - 1];
  if (last) {
    workingRows.forEach(function (r) { r.el.classList.toggle("now", r === last); });
    last.el.classList.toggle("final", last.el.dataset.final === "1");
  }
  if (changed && workingSettle) workingSettle();
}
function workingSync(k) {
  const pending = workingRows.filter(function (r) { return r.index >= workingFresh; });
  if (pending.length < 2 || !workingRows.some(function (r) { return r.el.classList.contains("pending"); })) return;
  const n = Math.max(1, parts.length);
  let changed = false, newest = null;
  pending.forEach(function (r, f) {
    if (Math.floor((f * n) / pending.length) <= k && r.el.classList.contains("pending")) { r.el.classList.remove("pending"); changed = true; newest = r; }
  });
  if (!changed) return;
  workingRows.forEach(function (r) { r.el.classList.remove("now", "final"); });
  const shown = workingRows.filter(function (r) { return !r.el.classList.contains("pending"); });
  const lastRow = shown[shown.length - 1];
  lastRow.el.classList.add("now");
  if (lastRow === workingRows[workingRows.length - 1] && lastRow.el.dataset.final === "1") lastRow.el.classList.add("final");
  if (workingSettle) workingSettle();
}      // remembers the working board so older lines slide up smoothly

function boardFits() { return boardContentEl.scrollHeight <= boardContentEl.clientHeight + 2; }

function clearPages() {
  clearTimeout(pageTimer);
  pageSeq++;
  if (boardDotsEl) { boardDotsEl.hidden = true; boardDotsEl.replaceChildren(); }
}

function setBoardZoom(z) { boardContentEl.style.setProperty("--bz", String(z)); }

function showBoardPage(items, pages, n, auto) {
  items.forEach(function (li, i) { li.style.display = (i >= pages[n].from && i < pages[n].to) ? "" : "none"; });
  boardContentEl.classList.remove("page-in");
  void boardContentEl.offsetWidth;
  boardContentEl.classList.add("page-in");
  boardContentEl.scrollTop = 0;
  Array.from(boardDotsEl.children).forEach(function (d, i) { d.classList.toggle("is-on", i === n); });
}

function fitBoard(segment) {
  clearPages();
  if (boardContentEl.querySelector(".board-working")) { boardContentEl.classList.remove("cols2"); setBoardZoom(1); return; }   // the working board scrolls by itself
  boardContentEl.classList.remove("cols2");
  setBoardZoom(1);
  if (boardFits()) return;

  // 1) shrink a little
  for (let z = 0.94; z >= 0.8; z -= 0.04) {
    setBoardZoom(z.toFixed(2));
    if (boardFits()) return;
  }

  const list = boardContentEl.querySelector(".board-list, .board-steps");
  if (!list) { setBoardZoom(0.86); return; }

  // 2) wide board: two columns with a ruled line
  if (boardContentEl.clientWidth >= 480) {
    boardContentEl.classList.add("cols2");
    for (let z = 1; z >= 0.8; z -= 0.05) {
      setBoardZoom(z.toFixed(2));
      if (boardFits()) return;
    }
    boardContentEl.classList.remove("cols2");
  }

  // 3) pages
  setBoardZoom(0.9);
  const items = Array.from(list.children);
  if (items.length < 3) return;
  let perPage = items.length;
  while (perPage > 1) {
    items.forEach(function (li, i) { li.style.display = i < perPage ? "" : "none"; });
    if (boardFits()) break;
    perPage--;
  }
  const pages = [];
  for (let from = 0; from < items.length; from += perPage) pages.push({ from: from, to: Math.min(from + perPage, items.length) });
  if (pages.length < 2) { items.forEach(function (li) { li.style.display = ""; }); return; }

  boardDotsEl.replaceChildren();
  pages.forEach(function (p, n) {
    const dot = makeEl("button", "board-dot");
    dot.type = "button";
    dot.setAttribute("aria-label", "Board page " + (n + 1));
    dot.addEventListener("click", function () { clearTimeout(pageTimer); pageSeq++; showBoardPage(items, pages, n); });
    boardDotsEl.append(dot);
  });
  boardDotsEl.hidden = false;
  liveShowAll(); liveItems = [];                  // a paged list is written page by page, not point by point
  showBoardPage(items, pages, 0);

  // turn the page by itself, spread over roughly the time the lecturer needs for this section
  const words = ((segment && segment.speech) || "").split(/\s+/).length;
  const total = Math.max(8, words / (2.5 * (speechSpeed || 1)));
  const each = Math.max(4, Math.min(14, total / pages.length)) * 1000;
  const mySeq = pageSeq;
  let page = 0;
  (function turn() {
    pageTimer = setTimeout(function () {
      if (mySeq !== pageSeq) return;
      if (!isPlaying) { turn(); return; }
      if (page < pages.length - 1) { page++; showBoardPage(items, pages, page); turn(); }
    }, each);
  })();
}

function fitBoardSoon(segment) {
  const mine = segment;
  requestAnimationFrame(function () { fitBoard(mine); });
  // equations (KaTeX) finish drawing a little later and change the height, so measure again
  [500, 1500].forEach(function (ms) {
    setTimeout(function () {
      if (lesson && lesson.segments[current] === mine && !boardDotsEl.children.length) fitBoard(mine);
    }, ms);
  });
}

// Turn $...$ and $$...$$ on the board into real equations. KaTeX loads a moment after the page,
// so if it is not ready yet we try again a few times. If it never loads, the plain text stays.
function renderMath(element, attempt) {
  attempt = attempt || 0;
  if (typeof window.renderMathInElement === "function") {
    try {
      window.renderMathInElement(element, {
        delimiters: [
          { left: "$$", right: "$$", display: true },
          { left: "$", right: "$", display: false }
        ],
        throwOnError: false
      });
    } catch (error) { /* leave the plain text */ }
    return;
  }
  if (attempt < 20) setTimeout(function () { renderMath(element, attempt + 1); }, 250);
}


/* ---------------------------------------------------------
   5. CHOOSING A VOICE
   Prefer a local English voice. Online voices ("Google ...",
   "... Online (Natural)") are slower and less reliable here.
   --------------------------------------------------------- */
// ----- Male or female lecturer -----
// Phones do not say whether a voice is male or female, so we guess from the voice name.
// The learner can always switch in the settings (and that choice is remembered).
const MALE_VOICE_RE   = /\b(david|mark|guy|ryan|alex|daniel|george|james|richard|christopher|eric|thomas|fred|paul|brian|matthew|male)\b|#male/i;
const FEMALE_VOICE_RE = /\b(zira|hazel|susan|samantha|victoria|karen|moira|fiona|aria|jenny|linda|heather|catherine|emma|eva|hedda|tessa|serena|joanna|salli|kimberly|female)\b|#female|female_\d/i;
let lecturerGender = "male";

function voiceLabel(v) { return v.name + " " + (v.voiceURI || ""); }

function savedLecturer() {
  try { const g = localStorage.getItem("lecturer"); return g === "female" || g === "male" ? g : ""; } catch (e) { return ""; }
}

// With no saved choice: male if the phone has a male voice, female if it only has female voices, otherwise male
function detectLecturer() {
  if (!speechSupported) return "male";
  const english = window.speechSynthesis.getVoices().filter(function (v) { return v.lang && v.lang.toLowerCase().replace("_", "-").startsWith("en"); });
  const hasMale = english.some(function (v) { return MALE_VOICE_RE.test(voiceLabel(v)); });
  const hasFemale = english.some(function (v) { return FEMALE_VOICE_RE.test(voiceLabel(v)); });
  if (hasMale) return "male";
  if (hasFemale) return "female";
  return "male";
}

// Swaps the face pictures (male or female set)
function applyLecturer(gender) {
  lecturerGender = gender === "female" ? "female" : "male";
  const folder = lecturerGender === "female" ? "images/sprites_f/" : "images/sprites/";
  Object.keys(FACES).forEach(function (name) { FACES[name] = folder + name + ".webp"; new Image().src = FACES[name]; });
  if (faceImgEl) faceImgEl.src = FACES[currentFace] || FACES.closed;
  const picker = document.getElementById("lecturerSelect");
  if (picker) picker.value = lecturerGender;
  boxUseSet(lecturerGender);
  boxRefresh();
}

function pickVoice() {
  if (!speechSupported) return null;
  const voices = window.speechSynthesis.getVoices();
  const english = voices.filter(function (v) {
    return v.lang && v.lang.toLowerCase().replace("_", "-").startsWith("en");
  });
  if (english.length === 0) return null;

  // A voice the learner picked earlier wins
  let saved = "";
  try { saved = localStorage.getItem("lecturerVoice") || ""; } catch (e) {}
  if (saved) {
    const found = english.find(function (v) { return v.name === saved; });
    if (found) return found;
  }

  function score(v) {
    let points = 0;
    if (v.localService) points += 10;                    // stored on this computer
    const lang = v.lang.toLowerCase().replace("_", "-");
    if (lang === "en-gb" || lang === "en-ng") points += 3;
    else if (lang === "en-us") points += 2;
    if (/natural|online/i.test(v.name)) points -= 5;     // online voices lag
    // Prefer a voice that matches the lecturer's face (male or female)
    const isMale = MALE_VOICE_RE.test(voiceLabel(v)), isFemale = FEMALE_VOICE_RE.test(voiceLabel(v));
    if (lecturerGender === "female") { if (isFemale) points += 12; if (isMale) points -= 4; }
    else { if (isMale) points += 12; if (isFemale) points -= 4; }
    return points;
  }
  english.sort(function (a, b) { return score(b) - score(a); });
  return english[0];
}

// Fills the voice picker in the controls
function fillVoicePicker() {
  const picker = document.getElementById("voiceSelect");
  if (!picker || !speechSupported) return;
  const english = window.speechSynthesis.getVoices().filter(function (v) {
    return v.lang && v.lang.toLowerCase().replace("_", "-").startsWith("en");
  });
  if (english.length === 0) return;
  picker.innerHTML = "";
  english.forEach(function (v) {
    const option = document.createElement("option");
    option.value = v.name;
    option.textContent = v.name.replace(/^Microsoft |^Google /, "");
    picker.appendChild(option);
  });
  if (chosenVoice) picker.value = chosenVoice.name;
}

applyLecturer("male");        // one lecturer for now (the female set is not made yet)
boxInit();   // the waist-up lecturer box (needs the lecturer choice above)

// The settings choice: Male / Female lecturer (face and voice together)
(function setupLecturerChoice() {
  const picker = document.getElementById("lecturerSelect");
  if (!picker) return;
  picker.value = lecturerGender;
  picker.addEventListener("change", function () {
    try { localStorage.setItem("lecturer", picker.value); localStorage.removeItem("lecturerVoice"); } catch (e) { /* fine */ }
    applyLecturer(picker.value);
    chosenVoice = pickVoice();
    fillVoicePicker();
    clipCache.clear();                       // natural-voice clips are per lecturer
    if (isPlaying && lesson) { stopSpeaking(); showSegment(current, true); }
  });
})();

if (speechSupported) {
  chosenVoice = pickVoice();
  // Chrome loads its voice list a moment after the page opens
  window.speechSynthesis.onvoiceschanged = function () {
    // (the lecturer is always the male one for now, whatever voices the phone has)
    chosenVoice = pickVoice(); fillVoicePicker();
  };
  fillVoicePicker();
  const voicePickerEl = document.getElementById("voiceSelect");
  if (voicePickerEl) voicePickerEl.addEventListener("change", function () {
    try { localStorage.setItem("lecturerVoice", voicePickerEl.value); } catch (e) {}
    chosenVoice = pickVoice();
    if (isPlaying && lesson) { stopSpeaking(); showSegment(current, true); }   // hear the new voice straight away
  });
}


/* ---------------------------------------------------------
   6. SPEAKING
   --------------------------------------------------------- */

// Cuts the text of a segment into sentences. If the segment has an exact quote,
// the lecturer reads it out first.
function splitIntoParts(segment) {
  // (the server already makes sure any exact sentence from the material is part of "speech")
  const text = segment.speech;
  const pieces = text.match(/[^.!?]+[.!?]+["')\]]*|[^.!?]+$/g) || [text];
  return pieces.map(function (p) { return p.trim(); }).filter(Boolean);
}

/* ---------------------------------------------------------
   NATURAL VOICE (made once on the server, saved, and played here as a small sound file)
   - The server says whether it is switched on (/api/health). If it is, the settings sheet gets a "Voice type" choice.
   - We ask for a few sentences at a time and fetch the NEXT piece while this one plays, so there are no gaps.
   - If anything goes wrong (daily limit, no internet), we quietly use the phone voice for a while.
   --------------------------------------------------------- */
const CLOUD = { available: false };
let cloudDownUntil = 0;            // after a failure we use the phone voice until this time
let audioCtx = null, gainNode = null, currentSource = null;
const clipCache = new Map();       // text -> promise of the decoded sound

function wantsNatural() {
  // No choice saved yet: the app's own voice is the default when the server has it (CLOUD.defaultOn)
  try { const v = localStorage.getItem("voiceMode"); return v === null ? Boolean(CLOUD.defaultOn) : (v === "natural" || v === "gemini"); } catch (e) { return Boolean(CLOUD.defaultOn); }
}
// Which engine the server should use: the app's own voice, or the limited Gemini one when the learner chose it
function voiceEngine() {
  try { return localStorage.getItem("voiceMode") === "gemini" ? "gemini" : "app"; } catch (e) { return "app"; }
}
function cloudActive() {
  return CLOUD.available && wantsNatural() && Date.now() > cloudDownUntil;
}

// Sound must be unlocked by a tap. playCurrent() calls this inside the Start/Resume tap.
function ensureAudio() {
  if (!audioCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return false;
    audioCtx = new AC();
    analyserNode = audioCtx.createAnalyser();
    analyserNode.fftSize = 1024;
    analyserData = new Uint8Array(analyserNode.fftSize);
    gainNode = audioCtx.createGain();
    analyserNode.connect(gainNode);     // the analyser sits BEFORE the volume, so Mute still moves the mouth
    gainNode.connect(audioCtx.destination);
  }
  if (audioCtx.state === "suspended") audioCtx.resume();
  return true;
}

function stopClip() {
  usingCloudAudio = false;
  if (currentSource) {
    const old = currentSource;
    currentSource = null;
    old.onended = null;
    try { old.stop(); } catch (e) { /* already stopped */ }
  }
}

// Downloads one clip and turns it into sound. Remembered, so repeating is instant.
function getClip(text) {
  const cacheKey = voiceEngine() + "|" + lecturerGender + "|" + text;
  if (clipCache.has(cacheKey)) return clipCache.get(cacheKey);
  const job = (async function () {
    let response;
    const timeout = new Promise(function (_, reject) { setTimeout(function () { reject(new Error("voice took too long")); }, 110000); });
    response = await Promise.race([
      apiFetch("/api/voice", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: text, gender: lecturerGender, engine: voiceEngine() }) }),
      timeout
    ]);
    if (!response.ok) throw new Error("voice HTTP " + response.status);
    const bytes = await response.arrayBuffer();
    ensureAudio();
    const buffer = await audioCtx.decodeAudioData(bytes);
    // Auto-volume for the mouth: deep or quiet voices would barely open it, so measure this clip and scale to suit
    const data = buffer.getChannelData(0), win = Math.floor(buffer.sampleRate * 0.05), loud = [];
    for (let a = 0; a + win < data.length; a += win) { let q = 0; for (let k = a; k < a + win; k++) q += data[k] * data[k]; loud.push(Math.sqrt(q / win)); }
    loud.sort(function (x, y) { return x - y; });
    const p90 = loud[Math.floor(loud.length * 0.9)] || 0.1;
    buffer.mouthGain = Math.max(2, Math.min(30, 0.6 / p90));
    return buffer;
  })();
  clipCache.set(cacheKey, job);
  job.catch(function () { clipCache.delete(cacheKey); });
  if (clipCache.size > 14) clipCache.delete(clipCache.keys().next().value);   // keep memory small
  return job;
}

// A "chunk" = a few sentences (about 260 letters) spoken as one clip, starting at sentence number "from".
function chunkAt(segmentParts, from) {
  let n = 0, text = "";
  while (from + n < segmentParts.length) {
    const piece = segmentParts[from + n];
    if (n > 0 && (text + " " + piece).length > 260) break;
    text += (n ? " " : "") + piece;
    n++;
  }
  return n ? { text: text, n: n } : null;
}

// While one clip plays, fetch the next one (in this segment, or the start of the next segment)
function prefetchAfter(nextFrom) {
  let next = chunkAt(parts, nextFrom);
  if (!next && lesson && lesson.segments[current + 1] && !lesson.segments[current].checkAfter && !lesson.segments[current].endsLesson) {
    next = chunkAt(splitIntoParts(lesson.segments[current + 1]), 0);
  }
  if (next && next.text.length <= 690) getClip(next.text).catch(function () { /* handled when it is needed */ });
}

function speakChunkCloud(token) {
  const chunk = chunkAt(parts, partIndex);
  if (!chunk || chunk.text.length > 690) { speakPartPhone(token, false); return; }

  if (!speakingNow) statusEl.textContent = "Preparing the voice...";
  getClip(chunk.text).then(function (buffer) {
    if (token !== speakToken) return;
    ensureAudio();
    const source = audioCtx.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = speechSpeed;
    source.connect(analyserNode);
    gainNode.gain.value = isMuted ? 0 : 1;      // muted still "speaks" silently, so timing stays the same
    clipGain = buffer.mouthGain || 5;
    currentSource = source;
    usingCloudAudio = true;
    setSpeaking(true);
    source.onended = function () {
      if (currentSource === source) currentSource = null;
      if (token !== speakToken) return;
      partIndex += chunk.n;
      if (partIndex < parts.length) {
        speakPart(token, false);
      } else {
        setSpeaking(false);
        segmentSpoken();
      }
    };
    source.start();
    prefetchAfter(partIndex + chunk.n);
  }).catch(function (error) {
    if (token !== speakToken) return;
    console.warn("Natural voice failed, using the phone voice for a while:", error && error.message);
    cloudDownUntil = Date.now() + 5 * 60 * 1000;
    statusEl.textContent = "Using the phone voice for now";
    speakPartPhone(token, false);
  });
}

// Ask the server if the natural voice is switched on; if so, show the choice in the settings
(async function checkNaturalVoice() {
  try {
    const response = await apiFetch("/api/health");
    const info = await response.json();
    if (!info.voice || !info.voice.on) return;
    CLOUD.available = true;
    CLOUD.defaultOn = info.voice.engine === "piper";           // the app's own voice is the default choice
    if (CLOUD.defaultOn) apiFetch("/api/voice-warm").catch(function () { /* fine */ });   // wake the voice server while the student reads
    const row = document.getElementById("voiceModeRow");
    const select = document.getElementById("voiceMode");
    if (row && select) {
      row.hidden = false;
      if (CLOUD.defaultOn) { const opt = select.querySelector('option[value="natural"]'); if (opt) opt.textContent = "App voice (recommended)"; }
      // the Gemini choice only exists when the server has it switched on
      if (!info.voice.gemini) { const g = select.querySelector('option[value="gemini"]'); if (g) g.remove(); }
      let savedMode = null;
      try { savedMode = localStorage.getItem("voiceMode"); } catch (e) { /* fine */ }
      select.value = (savedMode === "gemini" && info.voice.gemini) ? "gemini" : (wantsNatural() ? "natural" : "phone");
      select.addEventListener("change", function () {
        try { localStorage.setItem("voiceMode", select.value); } catch (e) { /* fine */ }
        cloudDownUntil = 0;
        if (isPlaying && lesson) { stopSpeaking(); showSegment(current, true); }   // hear the new voice straight away
      });
    }
  } catch (e) { /* server asleep or old version: the phone voice just stays */ }
})();


// Stops everything: voice, timers, and any pending start.
function stopSpeaking() {
  speakToken++;                         // makes all old voice events "stale"
  clearTimeout(startTimer);
  clearTimeout(startCheckTimer);
  clearTimeout(watchdogTimer);
  if (speechSupported) window.speechSynthesis.cancel();
  stopClip();
  setSpeaking(false);
}

// Green dot and status text. (The mouth itself is moved by faceLoop above.)
function setSpeaking(isSpeaking) {
  speakingDotEl.classList.toggle("is-speaking", isSpeaking);
  speakingNow = isSpeaking;
  if (isSpeaking) {
    boxResume();
    statusEl.textContent = "Speaking...";
  } else {
    boxPause();
    usingCloudAudio = false;
    statusEl.textContent = isPlaying ? "Teaching" : "Paused";
  }
}

// Start (or restart) speaking the current segment from a given sentence.
function playCurrent(fromPart) {
  if (!speechSupported && !cloudActive()) {
    statusEl.textContent = "This browser cannot speak. Use Chrome or Edge.";
    return;
  }
  if (CLOUD.available) ensureAudio();      // must happen inside the tap, or phones keep the sound locked

  parts = splitIntoParts(lesson.segments[current]);
  partIndex = Math.min(Math.max(fromPart || 0, 0), parts.length - 1);

  const synth = window.speechSynthesis;
  const wasBusy = speechSupported && (synth.speaking || synth.pending);

  stopSpeaking();
  const myToken = speakToken;           // the number of THIS run
  statusEl.textContent = "Starting...";  // instant feedback, so the button never feels dead

  // If something was speaking, wait a moment after cancel() before speaking again
  startTimer = setTimeout(function () {
    if (myToken !== speakToken) return;
    speakPart(myToken, false);
  }, wasBusy ? 150 : 0);
}

// Speaks the next piece: with the natural voice if it is on and working, otherwise the phone voice.
function speakPart(token, isRetry) {
  liveSync(partIndex);
  if (cloudActive()) speakChunkCloud(token);
  else speakPartPhone(token, isRetry);
}

// The whole segment has been spoken: go on to the quiz question, the next segment, or the end.
function segmentSpoken() {
  liveShowAll();
  if (lesson.segments[current].endsLesson) {
    finishLesson();                       // a quiz re-teach segment ends the lesson when it is done
  } else if (lesson.segments[current].checkAfter) {
    askUnderstanding();                   // "Does that make sense?"
  } else if (isSoftCheckPoint(current)) {
    softCheck();                          // "Do you understand?" in the middle of the lesson (does not wait for a tap)
  } else {
    goTo(current + 1);                    // otherwise the next segment
  }
}

// Speaks ONE sentence (parts[partIndex]) with the phone's own voice; when it ends, speaks the next one.
function speakPartPhone(token, isRetry) {
  const synth = window.speechSynthesis;
  const text = parts[partIndex];

  const utterance = new SpeechSynthesisUtterance(text);
  if (!chosenVoice) chosenVoice = pickVoice();
  if (chosenVoice) {
    utterance.voice = chosenVoice;
    utterance.lang = chosenVoice.lang;
  } else {
    utterance.lang = "en-GB";
  }
  utterance.rate = 0.95 * speechSpeed;
  utterance.volume = isMuted ? 0 : 1;     // muted still "speaks" silently, so timing stays the same

  let started = false;
  let finished = false;   // becomes true once THIS sentence has been dealt with (so it is never counted twice)

  // Move on from this sentence. cancelFirst = true when the voice is stuck and we must stop it ourselves.
  function finishThisPart(cancelFirst) {
    if (finished || token !== speakToken) return;
    finished = true;
    clearTimeout(startCheckTimer);
    clearTimeout(watchdogTimer);

    function advance() {
      if (token !== speakToken) return;
      partIndex++;
      if (partIndex < parts.length) {
        speakPart(token, false);          // next sentence
      } else {
        setSpeaking(false);
        segmentSpoken();
      }
    }

    if (cancelFirst) {
      synth.cancel();
      setTimeout(advance, 150);
    } else {
      advance();
    }
  }

  utterance.onstart = function () {
    if (finished || token !== speakToken) return;
    started = true;
    clearTimeout(startCheckTimer);
    setSpeaking(true);
  };

  utterance.onend = function () {
    finishThisPart(false);
  };

  utterance.onerror = function (event) {
    if (finished || token !== speakToken) return;
    // "canceled" and "interrupted" happen when WE stop the voice on purpose
    if (event && (event.error === "canceled" || event.error === "interrupted")) return;
    console.error("Speech error:", event && event.error);
    finishThisPart(false);
  };

  currentUtterance = utterance;     // keep a reference so Chrome does not delete it
  synth.resume();                   // some Chrome versions get stuck in "paused"
  synth.speak(utterance);

  // WATCHDOG 1: the voice should START within 4 seconds. If not, try once more, then give up.
  clearTimeout(startCheckTimer);
  startCheckTimer = setTimeout(function () {
    if (finished || started || token !== speakToken) return;
    if (!isRetry) {
      console.warn("The voice did not start, trying again.");
      finished = true;                        // ignore anything the old attempt still says
      synth.cancel();
      startTimer = setTimeout(function () {
        if (token !== speakToken) return;
        speakPart(token, true);
      }, 150);
    } else {
      voiceFailed();
    }
  }, 4000);

  // WATCHDOG 2: the voice should FINISH within a bit more than the expected time.
  // About 2.5 words per second at normal speed.
  const words = text.split(/\s+/).length;
  const expectedSeconds = words / (2.5 * utterance.rate);
  clearTimeout(watchdogTimer);
  watchdogTimer = setTimeout(function () {
    if (finished || token !== speakToken) return;
    console.warn("The voice never said it finished, moving on.");
    finishThisPart(true);
  }, (expectedSeconds * 1.6 + 5) * 1000);
}

function voiceFailed() {
  liveShowAll();
  isPlaying = false;
  stopSpeaking();
  btnPlay.textContent = "▶ Resume";
  statusEl.textContent = "The voice did not start. Press Resume to try again.";
}


/* ---------------------------------------------------------
   7. SHOWING A SEGMENT
   --------------------------------------------------------- */
function showSegment(index, shouldSpeak) {
  current = index;
  partIndex = 0;
  const segment = lesson.segments[current];
  const total = lesson.segments.length;

  renderBoard(segment);
  if (shouldSpeak) liveHideAll(); else liveShowAll();
  subtitleEl.textContent = segment.subtitle;

  // The top bar shows the topic that is being taught right now
  if (segment.topic) lessonTitleEl.textContent = segment.topic;

  if (playlist) {
    // "Topic 2 of 5 - section 3 of 9": the position inside the current topic
    const sameTopic = lesson.segments.filter(function (s) { return s.topicIndex === segment.topicIndex; });
    const local = sameTopic.indexOf(segment) + 1;
    const topics = playlist.entries.length;
    progressFillEl.style.width = ((segment.topicIndex + local / sameTopic.length) / topics) * 100 + "%";
    progressTextEl.textContent = "Topic " + (segment.topicIndex + 1) + " of " + topics + " · section " + local + " of " + sameTopic.length;
  } else {
    progressFillEl.style.width = ((current + 1) / total) * 100 + "%";
    progressTextEl.textContent = "Section " + (current + 1) + " of " + total;
  }

  // Near the end of this topic: start preparing the next topic so there is no long wait
  if (playlist && shouldSpeak && current >= total - 3) { prefetchNextTopic(); if (!hasMoreTopics()) offerNextLesson(false); }

  if (shouldSpeak) playCurrent(0);
}

function goTo(index) {
  if (!lesson) return;
  closeCheck();
  if (index < 0) index = 0;

  if (index >= lesson.segments.length) {
    // The topic is finished. If the unit has more topics, bring the next one; otherwise the lesson is over.
    if (hasMoreTopics()) advanceTopic(); else finishLesson();
    return;
  }
  showSegment(index, isPlaying);
}


/* ---------------------------------------------------------
   A UNIT IS SEVERAL TOPICS IN A ROW (the "playlist")
   Each topic is its own lesson from the server. While you listen to one,
   the next is prepared in the background, then added to the end.
   --------------------------------------------------------- */
let playlist = null;          // { entries:[{sectionId, part, title}], index, prefs, label } or null
let nextTopicPromise = null;  // the next topic's lesson, while it is being fetched
let waitingForTopic = false;  // true when fetching the next topic failed (Resume tries again)

// Writes topic information on each segment, so the board, progress and questions know which topic they belong to
function tagSegments(segments, topicIndex, topicTitle, source) {
  segments.forEach(function (seg) {
    seg.topic = topicTitle;
    seg.topicIndex = topicIndex;
    if (source.docId) seg.ref = { sectionId: source.sectionId, part: source.part, scope: source.scope || "own" };
  });
}

function hasMoreTopics() {
  return Boolean(playlist) && playlist.index + 1 < playlist.entries.length;
}

function prefetchNextTopic() {
  if (!hasMoreTopics() || nextTopicPromise) return;
  const entry = playlist.entries[playlist.index + 1];
  const isLast = playlist.index + 2 === playlist.entries.length;
  nextTopicPromise = fetchTopicLesson(lesson.docId, entry, entry.position || (isLast ? "last" : "middle"), playlist.prefs)
    .then(function (data) { return { ok: true, data: data }; },
          function (error) { return { ok: false, error: error }; });
}

let advancingTopic = false;   // stops a second tap on "Next" from adding the same topic twice

async function advanceTopic() {
  if (advancingTopic) return;
  advancingTopic = true;
  prefetchNextTopic();
  const stopTimer = startWaitTimer(function (message) {
    subtitleEl.textContent = message;
    statusEl.textContent = "Preparing the next topic...";
  }, "Preparing the next topic");

  const result = await nextTopicPromise;
  stopTimer();
  nextTopicPromise = null;
  advancingTopic = false;

  if (!result.ok) {
    // Pause here. Pressing Resume tries again.
    waitingForTopic = true;
    isPlaying = false;
    stopSpeaking();
    btnPlay.textContent = "▶ Resume";
    subtitleEl.textContent = result.error.message + " Press Resume to try again.";
    statusEl.textContent = "Paused";
    return;
  }

  playlist.index++;
  const next = result.data;
  tagSegments(next.segments, playlist.index, next.sectionTitle || next.title, next);
  const firstNew = lesson.segments.length;
  lesson.segments = lesson.segments.concat(next.segments);
  showSegment(firstNew, isPlaying);
}


/* ---------------------------------------------------------
   "NEXT LESSON" BUTTON (top right)
   Near the end of what you are learning, the next unit or topic of the same course is offered.
   One tap prepares it and the classroom starts it, with no trip back to Contents.
   --------------------------------------------------------- */
const nextLessonBtn = document.getElementById("nextLessonBtn");
let nextPlan;                    // undefined = not looked up yet, null = nothing next, {entries,label} = ready
let nextPlanLoading = false;

function entriesForTopicHere(node, siblings) {      // same rule as the Contents page: first topic opens the unit, last topic closes it
  const index = siblings.indexOf(node);
  const first = index <= 0, last = index === siblings.length - 1;
  const out = [];
  for (let part = 0; part < (node.parts || 1); part++) {
    const intro = first && part === 0, recap = last && part === (node.parts || 1) - 1;
    out.push({ sectionId: node.id, part: part, position: intro && recap ? "only" : intro ? "first" : recap ? "last" : "middle",
      title: node.title + ((node.parts || 1) > 1 ? " (part " + (part + 1) + " of " + node.parts + ")" : "") });
  }
  return out;
}

async function planNextLesson() {
  if (nextPlan !== undefined || nextPlanLoading || !lesson || !lesson.docId || !playlist) return;
  nextPlanLoading = true;
  try {
    const response = await apiFetch("/api/doc/" + encodeURIComponent(lesson.docId));
    const data = await response.json();
    if (!response.ok) { nextPlan = null; return; }
    const isLeafNode = function (n) { return !n.children || n.children.length === 0; };
    const leaves = [], units = [];
    (function walk(nodes) {
      nodes.forEach(function (n) {
        if (isLeafNode(n)) leaves.push(n);
        else if (n.children.every(isLeafNode)) { units.push(n); n.children.forEach(function (c) { leaves.push(c); }); }
        else walk(n.children);
      });
    })(data.outline || []);
    const ids = playlist.entries.map(function (e) { return e.sectionId; });
    const lastId = ids[ids.length - 1];
    const manyTopics = new Set(ids).size > 1;
    const unitOfLast = units.find(function (u) { return u.children.some(function (c) { return c.id === lastId; }); });
    let plan = null;
    if (manyTopics && unitOfLast) {
      const at = units.indexOf(unitOfLast);
      const nextUnit = units[at + 1];
      if (nextUnit) {
        let entries = [];
        nextUnit.children.forEach(function (c) { entries = entries.concat(entriesForTopicHere(c, nextUnit.children)); });
        plan = { entries: entries, label: nextUnit.title };
      }
    } else {
      const at = leaves.findIndex(function (n) { return n.id === lastId; });
      const nextLeaf = at >= 0 ? leaves[at + 1] : null;
      if (nextLeaf) {
        const unit = units.find(function (u) { return u.children.indexOf(nextLeaf) >= 0; });
        plan = { entries: entriesForTopicHere(nextLeaf, unit ? unit.children : [nextLeaf]), label: nextLeaf.title };
      }
    }
    nextPlan = plan;
  } catch (error) {
    nextPlan = undefined;                       // try again later
  } finally {
    nextPlanLoading = false;
  }
}

// Big screens: the top bar covers the corner of the classroom, so the button lives IN the bar beside Contents.
function placeNextButton() {
  const tools = document.querySelector(".topbar-tools");
  const bar = window.matchMedia("(min-width: 800px)").matches;
  if (bar && tools && nextLessonBtn.parentNode !== tools) {
    tools.insertBefore(nextLessonBtn, tools.firstChild);
    nextLessonBtn.classList.add("in-bar");
  } else if (!bar && nextLessonBtn.classList.contains("in-bar")) {
    const stage = document.querySelector(".stage");
    if (stage) stage.append(nextLessonBtn);
    nextLessonBtn.classList.remove("in-bar");
  }
}
window.addEventListener("resize", function () { if (nextLessonBtn && !nextLessonBtn.hidden) placeNextButton(); });

async function offerNextLesson(finished) {
  if (!nextLessonBtn || !lesson || !lesson.docId || !playlist) return;
  if (nextPlan === undefined) await planNextLesson();
  if (!nextPlan) return;
  const short = nextPlan.label.length > 28 ? nextPlan.label.slice(0, 27) + "…" : nextPlan.label;
  nextLessonBtn.textContent = "Next: " + short;
  nextLessonBtn.title = "Next lesson: " + nextPlan.label;
  nextLessonBtn.classList.toggle("is-soft", !finished);       // faded while the lesson is still finishing, solid when it is done
  placeNextButton();
  nextLessonBtn.hidden = false;
}

if (nextLessonBtn) {
  nextLessonBtn.addEventListener("click", async function () {
    if (!nextPlan || nextLessonBtn.disabled) return;
    nextLessonBtn.disabled = true;
    isPlaying = false;
    stopSpeaking();
    nextLessonBtn.textContent = "Preparing…";
    subtitleEl.textContent = "Preparing the next lesson. It starts by itself.";
    try {
      const prefs = playlist.prefs;
      const first = await fetchTopicLesson(lesson.docId, nextPlan.entries[0], nextPlan.entries[0].position || "only", prefs);
      first.playlist = { entries: nextPlan.entries, index: 0, prefs: prefs, label: nextPlan.label };
      first.autoStart = true;
      sessionStorage.setItem("currentLesson", JSON.stringify(first));
      window.location.reload();
    } catch (error) {
      nextLessonBtn.disabled = false;
      nextLessonBtn.textContent = "Try again";
      subtitleEl.textContent = (error && error.message ? error.message : "Could not prepare the next lesson.") + " Tap Next lesson to try again.";
    }
  });
}

function finishLesson() {
  isPlaying = false;
  stopSpeaking();
  // Remove temporary quiz re-teach segments so a replay of the lesson stays clean
  lesson.segments = lesson.segments.filter(function (seg) { return !seg.temp; });
  showSegment(0, false);
  setReadyState();
  subtitleEl.textContent = lesson.docId
    ? "Lesson complete. Press Start to watch it again, or open Contents to pick another section."
    : "Lesson complete. Press Start to watch it again.";
  statusEl.textContent = "Lesson complete";
  offerNextLesson(true);
  // quiz.js defines offerQuiz(); it shows the "Take the quiz" button
  if (typeof offerQuiz === "function") offerQuiz();
}


/* ---------------------------------------------------------
   8. PLAY / PAUSE
   Pause = stop the voice but REMEMBER the sentence (partIndex).
   Resume = continue from that same sentence.
   --------------------------------------------------------- */
function setReadyState() {
  btnPlay.textContent = "▶ Start";
  statusEl.textContent = "Ready to teach";
}

function togglePlay() {
  if (!lesson) return;
  if (checkOpen) { checkYes(); return; }      // Resume while the question is showing = "Yes, continue"

  if (isPlaying) {
    isPlaying = false;
    stopSpeaking();
    btnPlay.textContent = "▶ Resume";
    statusEl.textContent = "Paused";
  } else if (waitingForTopic) {
    // The next topic failed to load earlier: try again
    waitingForTopic = false;
    isPlaying = true;
    btnPlay.textContent = "\u275A\u275A Pause";
    advanceTopic();
  } else {
    // Browsers only allow sound after a tap, which is why we never auto-start.
    isPlaying = true;
    btnPlay.textContent = "❚❚ Pause";
    playCurrent(partIndex);
  }
}


/* ---------------------------------------------------------
   9. BUTTON EVENTS
   --------------------------------------------------------- */
btnPlay.addEventListener("click", togglePlay);

btnPrev.addEventListener("click", function () {
  goTo(current - 1);
});

btnNext.addEventListener("click", function () {
  goTo(current + 1);
});

btnRepeat.addEventListener("click", function () {
  if (!lesson) return;
  isPlaying = true;
  btnPlay.textContent = "❚❚ Pause";
  playCurrent(0);                       // this segment again from its first sentence
});

btnMute.addEventListener("click", function () {
  isMuted = !isMuted;
  btnMute.textContent = isMuted ? "Unmute" : "Mute";
  if (isPlaying) playCurrent(partIndex);   // restart the current sentence with the new volume
});

if (speedSelect) {
  speedSelect.addEventListener("change", function () {
    speechSpeed = Number(speedSelect.value) || 1;
    if (isPlaying) playCurrent(partIndex);   // restart the current sentence at the new speed
  });
}


/* ---------------------------------------------------------
   10. ASK THE LECTURER
   Flow: pause the voice -> send the question and what is being taught to
   the server (POST /api/ask) -> the server returns ONE new segment ->
   we insert it right after the current segment -> play it ->
   the lesson then carries on with the next original segment.
   mode: "ask" (typed question), "simpler", "example", "diagram"
   --------------------------------------------------------- */
let isAsking = false;   // true while we wait for the server, so a second click is ignored


/* ---------------------------------------------------------
   "Does that make sense?" - asked after every answer
   --------------------------------------------------------- */
const checkBarEl = document.getElementById("checkBar");
let checkOpen = false;

function speakOneLine(text, done) {
  if (isMuted) { setTimeout(done, 900); return; }
  // Same voice as the lesson: if the app voice (or the Gemini voice) is on, use it for these short lines too
  if (cloudActive() && text.length < 200) {
    let fired = false;
    function once() { if (!fired) { fired = true; done(); } }
    const myToken = speakToken;
    getClip(text).then(function (buffer) {
      if (myToken !== speakToken) { once(); return; }
      ensureAudio();
      const source = audioCtx.createBufferSource();
      source.buffer = buffer;
      source.playbackRate.value = speechSpeed;
      source.connect(analyserNode);
      gainNode.gain.value = 1;
      clipGain = buffer.mouthGain || 5;
      currentSource = source;
      usingCloudAudio = true;
      setSpeaking(true);
      source.onended = function () {
        if (currentSource === source) currentSource = null;
        setSpeaking(false);
        once();
      };
      source.start();
    }).catch(function () { speakOneLinePhone(text, once); });
    setTimeout(once, 12000);              // safety: never get stuck
    return;
  }
  speakOneLinePhone(text, done);
}

function speakOneLinePhone(text, done) {
  if (!speechSupported) { setTimeout(done, 900); return; }
  const u = new SpeechSynthesisUtterance(text);
  if (chosenVoice) { u.voice = chosenVoice; u.lang = chosenVoice.lang; } else u.lang = "en-GB";
  u.rate = 0.95 * speechSpeed;
  let fired = false;
  function once() { if (!fired) { fired = true; done(); } }
  u.onend = once; u.onerror = once;
  setTimeout(once, 6000);                 // safety: never get stuck
  window.speechSynthesis.speak(u);
}

function askUnderstanding() {
  if (!checkBarEl) { goTo(current + 1); return; }
  checkOpen = true;
  isPlaying = false;
  btnPlay.textContent = "\u25B6 Resume";
  statusEl.textContent = "Waiting for you";
  checkBarEl.hidden = false;                 // the question itself is only spoken; the buttons pop up at the side
  speakOneLine("Does that make sense?", function () {});
}

/* ---- soft check-ins: while the lesson is running, the lecturer asks about three times ("Jacob, do you understand?").
        The buttons pop up; if you do nothing for about 3 seconds the lesson simply goes on, and the buttons stay a few
        more seconds so you can still tap Yes or Explain again. ---- */
let soft = null;            // { idx, continued, waitTimer, hideTimer }
let softCount = 0;

function isSoftCheckPoint(i) {
  const segs = lesson.segments;
  const seg = segs[i];
  if (!seg || seg.temp || seg.endsLesson || seg.checkAfter) return false;
  const n = segs.length;
  if (n < 5 || i >= n - 1) return false;
  const k = n >= 8 ? 4 : 3;                        // 3 check-ins in a normal topic, 2 in a short one
  for (let m = 1; m < k; m++) {
    if (i === Math.floor((n * m) / k) - 1) return true;
  }
  return false;
}

function softLine() {
  const name = (typeof getLearnerName === "function" && getLearnerName()) || "";
  const lines = [
    name ? name + ", do you understand?" : "Do you understand?",
    "Does that make sense so far?",
    "If anything is unclear, just ask me. I am here."
  ];
  const line = lines[softCount % lines.length];
  softCount++;
  return line;
}

function clearSoft() {
  if (soft) { clearTimeout(soft.waitTimer); clearTimeout(soft.hideTimer); }
  soft = null;
  const q = document.getElementById("checkQ");
  if (q) { q.hidden = true; q.textContent = ""; }
}

function softCheck() {
  if (!checkBarEl) { goTo(current + 1); return; }
  clearSoft();
  const idx = current;
  const line = softLine();
  soft = { idx: idx, continued: false, waitTimer: 0, hideTimer: 0 };
  const q = document.getElementById("checkQ");
  if (q) { q.textContent = line; q.hidden = false; }
  checkBarEl.hidden = false;
  statusEl.textContent = "Checking in...";
  const mine = soft;
  speakOneLine(line, function () {
    if (soft !== mine || mine.continued) return;
    mine.waitTimer = setTimeout(function () { softContinue(mine); }, 3000);
  });
}

function softContinue(mine) {
  if (soft !== mine || mine.continued) return;
  mine.continued = true;
  if (!isPlaying) { clearSoft(); closeCheck(); return; }
  goTo(mine.idx + 1);                              // goTo hides the bar, so put it back for a few seconds
  soft = mine;
  checkBarEl.hidden = false;
  const q = document.getElementById("checkQ");
  if (q) q.hidden = false;
  mine.hideTimer = setTimeout(function () { if (soft === mine) closeCheck(); }, 6000);
}

function closeCheck() {
  checkOpen = false;
  clearSoft();
  if (checkBarEl) checkBarEl.hidden = true;
}

function checkYes() {
  if (soft) {
    const mine = soft;
    if (!mine.continued) {
      stopSpeaking();
      clearTimeout(mine.waitTimer);
      mine.continued = true;
      closeCheck();
      goTo(mine.idx + 1);
    } else {
      closeCheck();
    }
    return;
  }
  if (!checkOpen) return;
  closeCheck();
  stopSpeaking();
  speakOneLine("Great, let's continue with the lesson.", function () {
    isPlaying = true;
    btnPlay.textContent = "\u275A\u275A Pause";
    goTo(current + 1);
  });
}

function checkNo() {
  if (soft) {
    const idx = soft.idx;
    closeCheck();
    stopSpeaking();
    if (current !== idx) showSegment(idx, false);   // explain the part he asked about, not the next one
    askLecturer("simpler", "");
    return;
  }
  if (!checkOpen) return;
  closeCheck();
  stopSpeaking();
  askLecturer("simpler", "");
}

if (checkBarEl) {
  document.getElementById("checkYes").addEventListener("click", checkYes);
  document.getElementById("checkNo").addEventListener("click", checkNo);
}

async function askLecturer(mode, questionText, options) {
  options = options || {};
  if (!lesson || isAsking) return;
  isAsking = true;
  closeCheck();

  // Pause, but remember the sentence so Resume still works if the question fails
  isPlaying = false;
  stopSpeaking();
  btnPlay.textContent = "\u25B6 Resume";

  // What the lecturer was just saying, and a little of what came before it
  const now = lesson.segments[current];
  const before = lesson.segments.slice(Math.max(0, current - 3), current);
  const prefs = loadPrefs();

  const stopTimer = startWaitTimer(function (message) {
    subtitleEl.textContent = message;
    statusEl.textContent = "Thinking...";
  }, "The lecturer is thinking");

  try {
    const data = await postJson("/api/ask", {
      mode: mode,
      question: questionText || "",
      lessonTitle: lesson.title,
      nowTeaching: options.topic ? "Quiz topic: " + options.topic : now.board.heading + ". " + now.speech,
      recentlyTaught: before.map(function (seg) { return seg.speech; }).join(" "),
      docId: lesson.docId || "",
      sectionId: now.ref ? now.ref.sectionId : "",
      scope: now.ref ? now.ref.scope : "own",
      part: now.ref ? now.ref.part : 0,
      level: prefs.level,
      difficulty: prefs.difficulty
    });

    // Put the answer right after the current segment, then play it
    if (mode === "ask") data.segment.board.tag = "Your question";
    if (mode === "reteach") data.segment.board.tag = "Let's try again";
    if (options.endAfter) {            // used by the quiz: play it, then stop the lesson
      data.segment.temp = true;
      data.segment.endsLesson = true;
    }
    if (!options.endAfter) data.segment.checkAfter = true;   // after the answer: "Does that make sense?"
    data.segment.topic = now.topic;                // the answer belongs to the topic being taught
    data.segment.topicIndex = now.topicIndex;
    data.segment.ref = now.ref;
    lesson.segments.splice(current + 1, 0, data.segment);
    isPlaying = true;
    btnPlay.textContent = "\u275A\u275A Pause";
    showSegment(current + 1, true);
  } catch (error) {
    console.error(error);
    subtitleEl.textContent = error.message + " Press Resume to continue the lesson.";
    statusEl.textContent = "Paused";
  } finally {
    stopTimer();
    isAsking = false;
  }
}

askForm.addEventListener("submit", function (event) {
  event.preventDefault();
  const question = askInput.value.trim();
  if (question === "") return;
  askInput.value = "";
  askLecturer("ask", question);
});

/* ---------------------------------------------------------
   SPEAK YOUR QUESTION (free: the browser's built-in speech recognition)
   Tap the mic, talk, and your words appear in the question box. Nothing is sent until you press Ask,
   so you can correct any word the computer got wrong. Works in Chrome and Edge (needs internet);
   on browsers that cannot do it, the mic button is hidden.
   --------------------------------------------------------- */
const btnMic = document.getElementById("btnMic");
const SpeechRecognitionClass = window.SpeechRecognition || window.webkitSpeechRecognition;
const normalPlaceholder = askInput.placeholder;
let recognizer = null;
let listening = false;

function micMessage(text) {
  askInput.placeholder = text;
  setTimeout(function () { if (!listening) askInput.placeholder = normalPlaceholder; }, 4000);
}

function stopListening() {
  if (recognizer) { try { recognizer.stop(); } catch (error) { /* already stopped */ } }
}

function startListening() {
  // The lecturer must be quiet, or the microphone would hear him instead of you
  if (isPlaying) togglePlay();

  const startText = askInput.value.trim();
  recognizer = new SpeechRecognitionClass();
  recognizer.lang = "en-NG";
  recognizer.interimResults = true;
  recognizer.continuous = false;

  recognizer.onstart = function () {
    listening = true;
    btnMic.classList.add("is-listening");
    btnMic.setAttribute("aria-label", "Stop listening");
    askInput.placeholder = "Listening... speak now";
  };

  recognizer.onresult = function (event) {
    let heard = "";
    for (let i = 0; i < event.results.length; i++) heard += event.results[i][0].transcript;
    askInput.value = (startText ? startText + " " : "") + heard.trim();
  };

  recognizer.onerror = function (event) {
    if (event.error === "not-allowed" || event.error === "service-not-allowed") {
      micMessage("The microphone is blocked. Allow it for this site in your browser, then try again.");
    } else if (event.error === "no-speech") {
      micMessage("I did not hear anything. Tap the mic and try again.");
    } else if (event.error === "network") {
      micMessage("Voice typing needs the internet. Check your connection.");
    } else if (event.error !== "aborted") {
      micMessage("Voice typing did not work. You can still type your question.");
    }
  };

  recognizer.onend = function () {
    listening = false;
    btnMic.classList.remove("is-listening");
    btnMic.setAttribute("aria-label", "Speak your question");
    if (askInput.placeholder === "Listening... speak now") askInput.placeholder = normalPlaceholder;
    askInput.focus();                 // the text is ready to read, fix and send
  };

  try { recognizer.start(); } catch (error) { micMessage("Voice typing could not start. Try again."); }
}

if (!SpeechRecognitionClass) {
  btnMic.hidden = true;
} else {
  btnMic.addEventListener("click", function () {
    if (listening) stopListening(); else startListening();
  });
}

// The quick buttons. Each one is marked in the HTML with data-mode="simpler" etc.
chips.forEach(function (chip) {
  chip.addEventListener("click", function () {
    if (!lesson) return;
    if (chip.id === "btnQuiz") return;          // the "Quiz me" button is handled by quiz.js
    if (chip.classList.contains("chip-end")) {
      finishLesson();
    } else {
      askLecturer(chip.dataset.mode || "ask", chip.dataset.mode ? "" : chip.textContent);
    }
  });
});


/* ---------------------------------------------------------
   LESSON SETTINGS (the gear): speed, voice, mute, repeat
   --------------------------------------------------------- */
const gearBtn = document.getElementById("btnGear");
const sheetEl = document.getElementById("settingsSheet");
function setSheet(open) {
  if (!sheetEl) return;
  sheetEl.hidden = !open;
  if (gearBtn) gearBtn.setAttribute("aria-expanded", open ? "true" : "false");
}
if (gearBtn && sheetEl) {
  gearBtn.addEventListener("click", function () { setSheet(sheetEl.hidden); });
  document.getElementById("sheetClose").addEventListener("click", function () { setSheet(false); });
  sheetEl.addEventListener("click", function (e) { if (e.target === sheetEl) setSheet(false); });
  document.addEventListener("keydown", function (e) { if (e.key === "Escape") setSheet(false); });
}

/* ---------------------------------------------------------
   11. START
   --------------------------------------------------------- */
loadLesson();



/* ---------------------------------------------------------
   HIDE / SHOW THE CONTROLS
   - The small arrow tab hides the controls so the classroom gets more room (remembered on this device).
   - On a computer the controls start hidden and slide up when the mouse goes near the bottom of the window.
   - On a phone they start visible; tap the tab to hide them, tap again to bring them back.
   --------------------------------------------------------- */
(function setupHideControls() {
  const controlsEl = document.getElementById("controls");
  const toggleEl = document.getElementById("ctrlToggle");
  const topbarEl = document.querySelector(".topbar");
  if (!controlsEl || !toggleEl) return;

  // The picture needs to know how tall the top bar is
  function measureTopbar() {
    if (topbarEl) document.documentElement.style.setProperty("--topbar-h", topbarEl.offsetHeight + "px");
  }
  function measureCtrl() {
    if (!document.body.classList.contains("controls-hidden")) document.documentElement.style.setProperty("--ctrl-h", controlsEl.offsetHeight + "px");
  }
  measureTopbar();
  measureCtrl();
  window.addEventListener("resize", function () { measureTopbar(); measureCtrl(); });

  const bigScreen = window.matchMedia("(min-width: 800px) and (hover: hover)").matches;
  let saved = null;
  try { saved = localStorage.getItem("controlsHidden"); } catch (e) { /* fine */ }
  let hidden = bigScreen ? true : (saved === null ? false : saved === "1");   // computer: the classroom never shrinks, the panel only overlays
  let pinned = false;                                                        // computer: opened by the arrow, stays until the arrow is pressed again

  function apply() {
    document.body.classList.toggle("controls-hidden", hidden);
    toggleEl.setAttribute("aria-expanded", hidden ? "false" : "true");
    toggleEl.setAttribute("aria-label", hidden ? "Show controls" : "Hide controls");
    if (!hidden) controlsEl.classList.remove("is-open");
    measureTopbar();
    measureCtrl();
  }
  apply();

  toggleEl.addEventListener("click", function () {
    if (bigScreen) {                              // computer: the arrow pins the panel open on top of the classroom (or closes it)
      pinned = !pinned;
      controlsEl.classList.toggle("is-open", pinned);
      toggleEl.classList.toggle("is-pinned", pinned);
      toggleEl.setAttribute("aria-expanded", pinned ? "true" : "false");
      return;
    }
    hidden = !hidden;
    try { localStorage.setItem("controlsHidden", hidden ? "1" : "0"); } catch (e) { /* fine */ }
    apply();
    if (hidden) controlsEl.classList.remove("is-open");
  });

  // Computer: mouse near the bottom brings the controls up; moving away hides them again
  document.addEventListener("mousemove", function (event) {
    if (!hidden || pinned) return;
    const typing = controlsEl.contains(document.activeElement) && document.activeElement.tagName === "INPUT";
    const sheetOpen = sheetEl && !sheetEl.hidden;
    if (event.clientY > window.innerHeight - 70) controlsEl.classList.add("is-open");
    else if (!typing && !sheetOpen && !controlsEl.matches(":hover")) controlsEl.classList.remove("is-open");
  });
})();


/* ---------- Light / Dark switch for the classroom (saved on this device) ---------- */
(function setupThemeSwitch() {
  const sel = document.getElementById("themeSelect");
  if (!sel) return;
  sel.value = document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
  sel.addEventListener("change", function () {
    document.documentElement.setAttribute("data-theme", sel.value);
    try { localStorage.setItem("lecturerTheme", sel.value); } catch (e) { /* fine */ }
  });
})();


/* ---------- computer: quick Lecturer / Voice buttons in the top bar (copies of the Settings ones, kept in sync) ---------- */
(function setupQuickSettings() {
  const ql = document.getElementById("quickLecturer");
  const qv = document.getElementById("quickVoice");
  const sl = document.getElementById("lecturerSelect");
  const sv = document.getElementById("voiceMode");
  const row = document.getElementById("voiceModeRow");
  if (!ql || !sl) return;

  if (qv && sv) {
    Array.from(sv.options).forEach(function (o) {
      const copy = document.createElement("option");
      copy.value = o.value;
      copy.textContent = "Voice: " + o.textContent.trim();
      qv.append(copy);
    });
  }

  function pull() {
    ql.value = sl.value;
    if (qv && sv) {
      qv.value = sv.value;
      qv.hidden = !row || row.hidden;     // only when the server has the natural voice switched on
    }
  }
  ql.addEventListener("change", function () { sl.value = ql.value; sl.dispatchEvent(new Event("change")); });
  sl.addEventListener("change", pull);
  if (qv && sv) {
    qv.addEventListener("change", function () { sv.value = qv.value; sv.dispatchEvent(new Event("change")); });
    sv.addEventListener("change", pull);
    if (row) new MutationObserver(pull).observe(row, { attributes: true, attributeFilter: ["hidden"] });
  }
  const gear = document.getElementById("btnGear");
  if (gear) gear.addEventListener("click", pull);
  pull();
  setTimeout(pull, 800);        // the lecturer is picked from the phone's voices a moment after the page opens
  setTimeout(pull, 2500);
})();


/* ---------- phone: first-time hint ("Change the lecturer here", "Pick a voice here") ----------
   Small messages pop up above the Settings (gear) button while it glows. It shows on the first 3 visits
   to the classroom and stops for good once the learner has opened Settings. */
(function setupFirstTimeHint() {
  const gear = document.getElementById("btnGear");
  const coach = document.getElementById("coach");
  if (!gear || !coach) return;
  if (window.matchMedia("(min-width: 800px)").matches) return;      // computers have the quick buttons instead

  function get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function set(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* fine */ } }

  function stopHint() {
    set("coachDone", "1");
    gear.classList.remove("gear-glow");
    coach.classList.remove("is-on");
    coach.hidden = true;
    clearAll();
  }
  gear.addEventListener("click", stopHint);

  if (get("coachDone") === "1") return;
  const seen = parseInt(get("coachCount") || "0", 10) || 0;
  if (seen >= 3) return;
  set("coachCount", String(seen + 1));

  const messages = [
    "Tap here to change the lecturer",
    "Pick a voice you like here",
    "Everything you can change is in this button"
  ];
  const timers = [];
  function clearAll() { timers.forEach(clearTimeout); timers.length = 0; }
  function later(fn, ms) { timers.push(setTimeout(fn, ms)); }

  function place() {
    const r = gear.getBoundingClientRect();
    if (r.bottom < 0 || r.top > window.innerHeight) return false;      // the gear is off the screen (page scrolled)
    coach.style.right = Math.max(8, window.innerWidth - r.right - 4) + "px";
    coach.style.bottom = (window.innerHeight - r.top + 12) + "px";
    return true;
  }

  function show(i) {
    if (i >= messages.length) { gear.classList.remove("gear-glow"); coach.hidden = true; return; }
    if (document.body.classList.contains("controls-hidden")) return;   // controls are hidden: nothing to point at
    coach.textContent = messages[i];
    coach.hidden = false;
    if (!place()) { coach.hidden = true; return; }
    requestAnimationFrame(function () { coach.classList.add("is-on"); });
    later(function () { coach.classList.remove("is-on"); }, 2600);
    later(function () { show(i + 1); }, 3200);
  }

  later(function () {
    if (document.body.classList.contains("controls-hidden")) return;
    gear.classList.add("gear-glow");
    show(0);
  }, 1800);
})();
