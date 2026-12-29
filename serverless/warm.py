"""Runs while the image is built: compiles the audio code once and keeps the result.

Numba otherwise recompiles it on every cold start, which is billed GPU time.
"""
import numpy as np
import soundfile as sf
from chatterbox.tts import ChatterboxTTS

rate = 24000
time = np.arange(rate * 6) / rate
sf.write("/tmp/warm.wav", 0.3 * np.sin(2 * np.pi * 180 * time) * (np.sin(2 * np.pi * 2 * time) > 0), rate)
ChatterboxTTS.from_local("/model", "cpu").prepare_conditionals("/tmp/warm.wav")
