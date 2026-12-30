"""RunPod Serverless worker: a reference voice and text in, speech out.

Nothing is stored here. The caller sends the reference voice with every job.
"""
import base64
import binascii
import io
import os
import re
import tempfile
import time

import soundfile as sf
import torch
from chatterbox.tts import ChatterboxTTS

MAX_TEXT = 3000
MAX_REFERENCE_BYTES = 6 * 1024 * 1024
MAX_REFERENCE_SECONDS = 30
# The model stops at about 40 seconds of speech, so long text is spoken in pieces.
MAX_PIECE = 280
PAUSE_SECONDS = 0.2
# Below the default of 0.5, which rushed: this speaks about 12% slower.
CFG_WEIGHT = 0.3
# The web app's host rejects responses over 4.5 MB, and base64 adds a third.
MAX_FLAC_BYTES = 3 * 1024 * 1024

started = time.perf_counter()
device = "cuda" if torch.cuda.is_available() else "cpu"
model = ChatterboxTTS.from_local(os.environ.get("MODEL_DIR", "/model"), device)
LOAD_SECONDS = round(time.perf_counter() - started, 2)


def split_text(text: str) -> list[str]:
    """Group whole sentences into pieces, cutting inside one only if it is too long."""
    parts: list[str] = []
    for sentence in re.split(r"(?<=[.!?…])\s+|\n+", text.strip()):
        sentence = " ".join(sentence.split())
        while len(sentence) > MAX_PIECE:
            window = sentence[:MAX_PIECE]
            cut = max(window.rfind(mark) + 1 for mark in (",", ";", ":"))
            if cut < MAX_PIECE // 3:
                cut = window.rfind(" ")
            if cut <= 0:
                cut = MAX_PIECE
            parts.append(sentence[:cut].strip())
            sentence = sentence[cut:].strip()
        if sentence:
            parts.append(sentence)

    pieces: list[str] = []
    for part in parts:
        if pieces and len(pieces[-1]) + 1 + len(part) <= MAX_PIECE:
            pieces[-1] += " " + part
        else:
            pieces.append(part)
    return pieces


def encode(audio, rate: int) -> tuple[bytes, str]:
    out = io.BytesIO()
    sf.write(out, audio, rate, format="FLAC")
    if out.tell() <= MAX_FLAC_BYTES:
        return out.getvalue(), "audio/flac"
    out = io.BytesIO()
    sf.write(out, audio, rate, format="MP3")
    return out.getvalue(), "audio/mpeg"


def handler(job):
    data = job["input"]
    text = data.get("text")
    if not isinstance(text, str) or not text.strip():
        return {"error": "Enter some text first."}
    if len(text) > MAX_TEXT:
        return {"error": f"Text is over {MAX_TEXT} characters."}

    begin = time.perf_counter()
    if data.get("builtin_voice"):
        model.conds = BUILTIN
    else:
        try:
            raw = base64.b64decode(data.get("voice") or "", validate=True)
        except (binascii.Error, TypeError, ValueError):
            return {"error": "The voice recording could not be read."}
        if not raw or len(raw) > MAX_REFERENCE_BYTES:
            return {"error": "Send a voice recording of up to 6 MB."}
        try:
            info = sf.info(io.BytesIO(raw))
        except Exception:
            return {"error": "The voice recording could not be read."}
        if not 1 <= info.duration <= MAX_REFERENCE_SECONDS:
            return {"error": f"The voice recording must be 1 to {MAX_REFERENCE_SECONDS} seconds long."}
        with tempfile.NamedTemporaryFile(suffix=".wav") as file:
            file.write(raw)
            file.flush()
            model.prepare_conditionals(file.name)
    learned = time.perf_counter()

    chunks = []
    for piece in split_text(text):
        if chunks:
            chunks.append(torch.zeros(1, int(model.sr * PAUSE_SECONDS)))
        chunks.append(model.generate(piece, cfg_weight=CFG_WEIGHT).cpu())
    audio = torch.cat(chunks, dim=1).squeeze(0).numpy()
    body, content_type = encode(audio, model.sr)
    return {
        "audio": base64.b64encode(body).decode(),
        "content_type": content_type,
        "seconds": round(len(audio) / model.sr, 2),
        "timings": {
            "load": LOAD_SECONDS,
            "voice": round(learned - begin, 2),
            "speech": round(time.perf_counter() - learned, 2),
            "device": torch.cuda.get_device_name() if device == "cuda" else device,
        },
    }


BUILTIN = model.conds

if __name__ == "__main__":
    import runpod

    runpod.serverless.start({"handler": handler})
