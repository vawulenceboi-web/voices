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
COPY handler.py check.py ./
CMD ["python", "handler.py"]
