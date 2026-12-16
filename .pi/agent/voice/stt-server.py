#!/usr/bin/env python3
"""Local faster-whisper STT daemon for pi voice mode.

POST /inference  body = 16-bit WAV; optional X-Prompt header (URI-encoded context)
                 -> {"text": ..., "segments": [{start, end, text}], "ms": ...}
GET  /health     -> {"ok": true, "model": ..., "device": ...}
POST /shutdown   -> stops the server

Env:
  PI_VOICE_MODEL     model name/path (default: picked to keep live passes fast, see pick_model)
  PI_VOICE_DEVICE    cuda | cpu (default: cuda, falls back to cpu)
  PI_VOICE_COMPUTE   compute type (default: int8_float16 on cuda, int8 on cpu)
  PI_VOICE_LANGUAGE  language code or "auto" (default: en)
  PI_VOICE_PROMPT    optional initial prompt to bias vocabulary
  PI_VOICE_PORT      port (default: 8178)
"""
import io
import json
import os
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOST = "127.0.0.1"
PORT = int(os.environ.get("PI_VOICE_PORT", "8178"))
LANGUAGE = os.environ.get("PI_VOICE_LANGUAGE", "en")
PROMPT = os.environ.get("PI_VOICE_PROMPT") or None


def pick_model(device):
    """Default model for this hardware.

    Whisper encodes a full 30s window per pass however short the clip, so the encoder
    size sets the live latency. Measured per pass on a 4 GB Quadro T1000 / i7-9750H:
    large-v3-turbo 2.2s (cpu 12s), small.en 0.6s (cpu 2.5s), base.en 0.2s (cpu 0.9s).
    """
    if os.environ.get("PI_VOICE_MODEL"):
        return os.environ["PI_VOICE_MODEL"]
    en = ".en" if LANGUAGE == "en" else ""
    if device == "cpu":
        return "base" + en
    try:
        out = subprocess.run(
            ["nvidia-smi", "--query-gpu=memory.total", "--format=csv,noheader,nounits"],
            capture_output=True, text=True, timeout=10, check=True,
        ).stdout
        vram_mb = int(out.split()[0])
    except Exception as e:  # noqa: BLE001
        print(f"[stt] can't read VRAM ({e}); assuming a large GPU", file=sys.stderr, flush=True)
        return "large-v3-turbo"
    return "large-v3-turbo" if vram_mb >= 6000 else "small" + en  # VRAM as a proxy for speed


class _Placeholder(BaseHTTPRequestHandler):
    pass


# Bind first: a second launcher racing us fails fast (EADDRINUSE) instead of loading a 2nd model.
# Requests arriving while the model loads simply wait in the listen backlog.
server = ThreadingHTTPServer((HOST, PORT), _Placeholder)

from faster_whisper import WhisperModel  # noqa: E402


def load_model():
    device = os.environ.get("PI_VOICE_DEVICE", "cuda")
    if device == "cuda":
        try:
            ct = os.environ.get("PI_VOICE_COMPUTE", "int8_float16")
            name = pick_model("cuda")
            return WhisperModel(name, device="cuda", compute_type=ct), name, "cuda", ct
        except Exception as e:  # noqa: BLE001
            print(f"[stt] cuda load failed ({e}); falling back to cpu", file=sys.stderr, flush=True)
    ct = os.environ.get("PI_VOICE_COMPUTE_CPU", "int8")
    name = pick_model("cpu")
    return WhisperModel(name, device="cpu", compute_type=ct, cpu_threads=min(8, os.cpu_count() or 4)), name, "cpu", ct


t0 = time.time()
model, MODEL, DEVICE, COMPUTE = load_model()
lock = threading.Lock()

# Warm-up so the first real request isn't slow (CUDA kernels / allocator).
try:
    import numpy as np

    list(model.transcribe(np.zeros(16000, dtype=np.float32), language="en", beam_size=1)[0])
except Exception as e:  # noqa: BLE001
    print(f"[stt] warmup failed: {e}", file=sys.stderr, flush=True)
print(f"[stt] {MODEL} on {DEVICE}/{COMPUTE} ready in {time.time() - t0:.1f}s on :{PORT}", file=sys.stderr, flush=True)


def decode_wav(wav: bytes):
    """16-bit PCM WAV -> float32 mono @16k (fast path, no PyAV)."""
    import wave

    import numpy as np

    with wave.open(io.BytesIO(wav), "rb") as w:
        ch, sw, rate, n = w.getnchannels(), w.getsampwidth(), w.getframerate(), w.getnframes()
        raw = w.readframes(n)
    if sw != 2:
        raise ValueError(f"unsupported sample width {sw}")
    audio = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    if ch > 1:
        audio = audio.reshape(-1, ch).mean(axis=1)
    if rate != 16000 and len(audio):
        idx = np.arange(0, len(audio), rate / 16000.0)
        audio = np.interp(idx, np.arange(len(audio)), audio).astype(np.float32)
    return audio


def transcribe(wav: bytes, prompt=None):
    try:
        audio = decode_wav(wav)
    except Exception:  # noqa: BLE001 - let faster-whisper try its own decoder
        audio = io.BytesIO(wav)
    if PROMPT and prompt:
        prompt = PROMPT + " " + prompt
    with lock:
        segments, _info = model.transcribe(
            audio,
            language=None if LANGUAGE == "auto" else LANGUAGE,
            beam_size=1,
            vad_filter=True,
            vad_parameters={"min_silence_duration_ms": 500},
            condition_on_previous_text=False,
            initial_prompt=prompt or PROMPT,
        )
        segs = [{"start": round(s.start, 2), "end": round(s.end, 2), "text": s.text.strip()} for s in segments]
    return " ".join(x["text"] for x in segs if x["text"]).strip(), segs


class Handler(BaseHTTPRequestHandler):
    def _json(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            self._json(200, {"ok": True, "model": MODEL, "device": DEVICE, "compute": COMPUTE, "pid": os.getpid()})
        else:
            self._json(404, {"error": "not found"})

    def do_POST(self):
        if self.path == "/shutdown":
            self._json(200, {"ok": True})
            threading.Thread(target=server.shutdown, daemon=True).start()
            return
        if self.path != "/inference":
            self._json(404, {"error": "not found"})
            return
        n = int(self.headers.get("Content-Length") or 0)
        wav = self.rfile.read(n)
        t = time.time()
        prompt = None
        if self.headers.get("X-Prompt"):
            from urllib.parse import unquote

            prompt = unquote(self.headers["X-Prompt"])[-400:] or None
        try:
            text, segs = transcribe(wav, prompt)
        except Exception as e:  # noqa: BLE001
            self._json(500, {"error": str(e)})
            return
        self._json(200, {"text": text, "segments": segs, "ms": int((time.time() - t) * 1000)})

    def log_message(self, *_args):
        pass


server.RequestHandlerClass = Handler
try:
    server.serve_forever()
finally:
    server.server_close()
