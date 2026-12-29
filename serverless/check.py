"""Runs in the finished image, on a CPU, before it is published."""
import base64
import io

import soundfile as sf

from handler import MAX_PIECE, handler, split_text

long = "One short sentence. " * 40 + "word " * 200 + "x" * 700
pieces = split_text(long)
assert all(0 < len(piece) <= MAX_PIECE for piece in pieces)
assert "".join("".join(pieces).split()) == "".join(long.split()), "splitting lost text"

assert "error" in handler({"input": {}})
assert "error" in handler({"input": {"text": "Hi", "voice": "not audio"}})
assert "error" in handler({"input": {"text": "Hi", "voice": base64.b64encode(b"junk").decode()}})

# A fresh process must find the compiled audio code saved by warm.py.
tone = io.BytesIO()
sf.write(tone, [0.3 * ((i // 60) % 2 * 2 - 1) for i in range(24000 * 5)], 24000, format="WAV")
cold = handler({"input": {"text": "Hi.", "voice": base64.b64encode(tone.getvalue()).decode()}})
assert cold["timings"]["voice"] < 6, cold["timings"]

first = handler({"input": {"text": "Hello there, this is a test of the voice.", "builtin_voice": True}})
audio, rate = sf.read(io.BytesIO(base64.b64decode(first["audio"])))
assert first["seconds"] > 1 and abs(audio).max() > 0.05, first["timings"]
wav = io.BytesIO()
sf.write(wav, audio, rate, format="WAV")
second = handler({"input": {"text": "This is a copy.", "voice": base64.b64encode(wav.getvalue()).decode()}})
assert second["seconds"] > 0.4, second
print("OK", cold["timings"], first["seconds"], first["timings"], second["seconds"], second["timings"])
