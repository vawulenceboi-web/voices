FROM python:3.11-slim

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# The model lives in the image, so starting a worker downloads nothing and needs
# no paid storage.
RUN python -c "from huggingface_hub import hf_hub_download as get; \
[get('ResembleAI/chatterbox', name, revision='5bb1f6ee58e50c3b8d408bc82a6d3740c2db6e18', local_dir='/model') \
for name in ('ve.safetensors', 't3_cfg.safetensors', 's3gen.safetensors', 'tokenizer.json', 'conds.pt')]" \
 && rm -rf /model/.cache

ENV MODEL_DIR=/model HF_HUB_OFFLINE=1 PYTHONUNBUFFERED=1
# Compiled audio code is saved for a generic processor, because RunPod's machines
# differ from the one that builds this image.
ENV NUMBA_CACHE_DIR=/numba NUMBA_CPU_NAME=generic NUMBA_CPU_FEATURES=""
COPY warm.py .
RUN python warm.py && rm /tmp/warm.wav

COPY handler.py session.py check.py ./
CMD ["python", "handler.py"]
