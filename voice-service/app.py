"""
Adroove voice service: turns text into speech with Piper (free, open source, runs on a small server).
It does ONE job: POST /speak {text, gender} -> a WAV sound file.
The main Adroove server calls this, saves the result, and every student gets the saved copy.
"""
import gc
import io
import os
import threading
import wave

import resource
import time

import onnxruntime as ort
from flask import Flask, Response, jsonify, request

# A free Render server has a tiny slice of one CPU. By default the voice engine starts several busy-waiting threads,
# which fight over that slice and make it very slow. One quiet thread is much faster on a small server.
_orig_session = ort.InferenceSession


def _small_session(path, sess_options=None, *args, **kwargs):
    so = sess_options or ort.SessionOptions()
    so.intra_op_num_threads = 1
    so.inter_op_num_threads = 1
    try:
        so.add_session_config_entry("session.intra_op.allow_spinning", "0")
    except Exception:  # noqa: BLE001
        pass
    return _orig_session(path, sess_options=so, *args, **kwargs)


ort.InferenceSession = _small_session
from piper import PiperVoice  # noqa: E402  (must come after the line above)

app = Flask(__name__)

HERE = os.path.dirname(os.path.abspath(__file__))
VOICES = {
    "male": os.path.join(HERE, "models", "en-us-ryan-medium.onnx"),      # the lecturer
    "female": os.path.join(HERE, "models", "en-us-lessac-medium.onnx"),  # the female lecturer
}
SECRET = os.environ.get("VOICE_KEY", "")     # optional shared password between the two servers
MAX_CHARS = 800

_loaded = {}
_load_lock = threading.Lock()
_speak_lock = threading.Lock()               # one sentence at a time keeps the small server calm


def get_voice(kind):
    # Only ONE voice is kept in memory (the free server has little RAM). Switching voice reloads in a second or two.
    with _load_lock:
        if kind not in _loaded:
            _loaded.clear()
            gc.collect()
            _loaded[kind] = PiperVoice.load(VOICES[kind])
        return _loaded[kind]


_boot_time = time.time()
_boot_note = {"status": "loading"}


def _boot_load():
    # Load the male voice in the background at start-up and write down how long it took (shows in the Render logs)
    try:
        t = time.time()
        get_voice("male")
        _boot_note.update(status="ready", load_seconds=round(time.time() - t, 1))
        print("[boot] male voice ready in %.1fs" % (time.time() - t), flush=True)
    except Exception as e:  # noqa: BLE001
        _boot_note.update(status="failed", error=str(e))
        print("[boot] voice failed: %s" % e, flush=True)


print("[boot] starting, loading the voice in the background", flush=True)
threading.Thread(target=_boot_load, daemon=True).start()


@app.get("/")
@app.get("/health")
def health():
    return jsonify(ok=True, loaded=sorted(_loaded.keys()))


@app.get("/selftest")
def selftest():
    """Open this address in a browser: it times one short sentence and shows what the server can do (no sound, no password)."""
    out = {"boot": _boot_note, "seconds_since_start": round(time.time() - _boot_time)}
    if _boot_note["status"] != "ready":
        out["message"] = "Still loading the voice. Refresh this page in a minute."
        return jsonify(out)
    try:
        t = time.time()
        voice = get_voice("male")
        out["load_seconds"] = round(time.time() - t, 2)
        t = time.time()
        buf = io.BytesIO()
        with _speak_lock:
            with wave.open(buf, "wb") as w:
                voice.synthesize_wav("Polymorphism means one interface, many forms.", w)
        out["synth_seconds"] = round(time.time() - t, 2)
        buf.seek(0)
        with wave.open(buf) as w:
            out["audio_seconds"] = round(w.getnframes() / w.getframerate(), 2)
    except Exception as e:  # noqa: BLE001
        out["error"] = str(e)
    out["memory_mb"] = round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024)
    out["cpu_count"] = os.cpu_count()
    try:
        out["cpu_quota"] = open("/sys/fs/cgroup/cpu.max").read().strip()
    except Exception:  # noqa: BLE001
        out["cpu_quota"] = "unknown"
    return jsonify(out)


@app.post("/speak")
def speak():
    if SECRET and request.headers.get("X-Voice-Key", "") != SECRET:
        return jsonify(error="not allowed"), 403
    data = request.get_json(silent=True) or {}
    text = " ".join(str(data.get("text", "")).split())
    if not text or len(text) > MAX_CHARS:
        return jsonify(error="text must be 1 to %d characters" % MAX_CHARS), 400
    kind = "female" if data.get("gender") == "female" else "male"
    try:
        voice = get_voice(kind)
        buf = io.BytesIO()
        started = time.time()
        with _speak_lock:
            with wave.open(buf, "wb") as w:
                voice.synthesize_wav(text, w)
        print("[speak] %d chars in %.1fs" % (len(text), time.time() - started), flush=True)
    except Exception as e:  # noqa: BLE001
        print("[speak] failed: %s" % e, flush=True)
        return jsonify(error="could not make speech: %s" % e), 500
    return Response(buf.getvalue(), mimetype="audio/wav")
