"""
Noveda voice service: turns text into speech with Piper (free, open source, runs on a small server).
It does ONE job: POST /speak {text, gender} -> a WAV sound file.
The main Noveda server calls this, saves the result, and every student gets the saved copy.
"""
import gc
import io
import os
import threading
import wave

from flask import Flask, Response, jsonify, request
from piper import PiperVoice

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


# Load the male voice in the background at start-up so the first request is faster
threading.Thread(target=lambda: get_voice("male"), daemon=True).start()


@app.get("/")
@app.get("/health")
def health():
    return jsonify(ok=True, loaded=sorted(_loaded.keys()))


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
        with _speak_lock:
            with wave.open(buf, "wb") as w:
                voice.synthesize_wav(text, w)
    except Exception as e:  # noqa: BLE001
        return jsonify(error="could not make speech: %s" % e), 500
    return Response(buf.getvalue(), mimetype="audio/wav")
