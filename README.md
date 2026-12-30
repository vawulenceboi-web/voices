# Chatterbox Voice Lab

A simple, self-hosted ElevenLabs-style voice cloning app for personal use, with
a local Next.js UI that proxies requests to a RunPod-hosted Chatterbox GPU API.

- Upload a **WAV**, any other **audio** (MP3/M4A/OGG/FLAC…), or a **video** (MP4/MOV/WEBM/MKV…) as the voice reference
- Pick a saved voice, type text, generate speech with a cloned voice
- The RunPod API key stays server-side in the local Next.js backend

## Architecture

| Layer    | Tech                                        | Role                                      |
| -------- | ------------------------------------------- | ----------------------------------------- |
| Frontend | Next.js (App Router) + Tailwind v4 + lucide | Browser control panel on `:3000`          |
| Local API | Next.js route handlers                     | Server-side proxy and credential boundary |
| Backend  | FastAPI + Uvicorn on RunPod                 | HTTP API on `:8000`, auth via Bearer key  |
| TTS      | Chatterbox (Resemble AI) + PyTorch on GPU   | Zero-shot voice cloning from a reference  |
| Convert  | ffmpeg (optional)                           | Video/audio → 24 kHz mono WAV reference   |

```
Browser (:3000) ──► Next API ──► RunPod FastAPI (:8000, Bearer key) ──► Chatterbox GPU ──► WAV
                                      │
                                      └── voices/ (uploaded references) + generated/ (output)
```

## Setup

### Backend (FastAPI + Chatterbox)

```bash
cd server
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
pip install chatterbox-tts        # install separately; see notes below
cp .env.example .env
sudo apt install ffmpeg           # needed only for video/audio uploads
```

Environment (`.env`):

| Variable                | Default    | Notes                                          |
| ----------------------- | ---------- | ---------------------------------------------- |
| `API_KEY`               | `change-me`| Bearer token the frontend must send            |
| `DEVICE`                | `cuda`     | Use `cpu` or `mps` (Apple Silicon) if no GPU   |
| `HOST` / `PORT`         | `0.0.0.0` / `8000` |                                        |
| `VOICE_DIR`             | `./voices` | Relative to the `server/` directory            |
| `GENERATED_DIR`         | `./generated` | Relative to the `server/` directory         |
| `MAX_REFERENCE_MB`      | `25`       | Upload size cap                                |
| `MAX_REFERENCE_SECONDS` | `30`       | Video/audio converted only up to this length   |
| `MAX_TEXT_LENGTH`       | `3000`     | TTS text cap                                   |
| `DEVELOPER_API_KEYS_DATABASE_URL` | unset | PostgreSQL DSN for the Supabase table that stores developer API-key hashes |
| `DEVELOPER_API_KEY_HASH_SECRET` | unset | Stable server-side HMAC secret for hashing developer keys |

When developer API keys are enabled, the backend creates this minimal Supabase
PostgreSQL table automatically:

```sql
CREATE TABLE IF NOT EXISTS developer_api_keys (
    id uuid PRIMARY KEY,
    developer_name text NOT NULL CHECK (length(btrim(developer_name)) > 0),
    key_hash text NOT NULL UNIQUE,
    key_prefix text NOT NULL,
    key_last4 text NOT NULL CHECK (length(key_last4) = 4),
    active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    revoked_at timestamptz
);
```

> **PyTorch/CUDA:** `chatterbox-tts` pulls in PyTorch. On a CUDA machine, install
> the torch build matching your CUDA version *before* `chatterbox-tts` so it is
> not replaced by the CPU wheel (see https://pytorch.org/get-started/locally/).

Run:

```bash
cd server
uvicorn app.main:app --host 0.0.0.0 --port 8000
```

First synthesis downloads the model weights from Hugging Face (several GB) and
can take a long time on CPU.

### Frontend (Next.js)

```bash
cd ..
npm install          # or: pnpm install
npm run dev          # http://localhost:3000
```

Configure the server-side bridge in `.env.local`:

```bash
{
  echo 'VOICE_API_BASE_URL=https://8c5buydqo1yexy-8000.proxy.runpod.net'
  awk -F= '$1=="API_KEY"{print "VOICE_API_KEY="$2}' server/.env
  echo 'VOICE_API_TIMEOUT_MS=600000'
} > .env.local
```

Do not use `NEXT_PUBLIC_*` for the voice API key.

> **Troubleshooting:** if `npm install` hangs with no output, your npm registry
> may be pointed at a mirror that is unreachable from this machine. Check
> `npm config get registry`; install with
> `npm install --registry=https://registry.npmjs.org` (or fix `~/.npmrc`).

## API

| Method | Path            | Auth  | Purpose                                    |
| ------ | --------------- | ----- | ------------------------------------------ |
| GET    | `/api/health`   | local | Proxy RunPod liveness check                |
| GET    | `/api/voices`   | local | List saved voices                          |
| POST   | `/api/voices`   | local | Upload WAV / audio / video reference       |
| POST   | `/api/tts`      | local | Generate speech `{voice_id, text}` → WAV   |
| GET    | `/api/developer-keys` | local | List masked developer API keys |
| POST   | `/api/developer-keys` | local | Create a developer API key; full key is returned once |
| POST   | `/api/developer-keys/{id}/revoke` | local | Revoke a developer API key |
| GET    | `/v1/voices` | Bearer `vsk_live_*` | Developer voice list |
| POST   | `/v1/audio/speech` | Bearer `vsk_live_*` | Developer TTS using an existing `voice_id` |
| WS     | `/v1/realtime` | Bearer `vsk_live_*` | Segmented realtime TTS over WebSocket |

```bash
curl http://localhost:3000/api/voices
curl -X POST -F 'file=@ref.wav' http://localhost:3000/api/voices
curl -X POST http://localhost:3000/api/tts \
  -H 'Content-Type: application/json' \
  -d '{"voice_id":"voice_xxx","text":"Hello from my application."}' --output speech.wav
```

Developer apps authenticate directly to the RunPod FastAPI service:

```bash
curl -H 'Authorization: Bearer vsk_live_xxx' https://YOUR-POD-8000.proxy.runpod.net/v1/voices
curl -X POST https://YOUR-POD-8000.proxy.runpod.net/v1/audio/speech \
  -H 'Authorization: Bearer vsk_live_xxx' \
  -H 'Content-Type: application/json' \
  -d '{"voice_id":"voice_xxx","text":"Hello from my bot."}' --output speech.wav
```

## Tests

```bash
cd server && ./.venv/bin/python -m pytest tests -q
```

## What was fixed in this branch

1. **Broken Chatterbox call** (`server/app/engine.py`) — the engine called
   `model.generate(text, audio_prompt=...)`; Chatterbox's argument is
   `audio_prompt_path`. TTS never worked without this fix.
2. **Hard-coded sample rate** — `torchaudio.save(..., 24000)` now uses the
   model's own `sr` attribute.
3. **No video support** — the whole point of the app ("clone a voice from a
   video"). Uploads of MP4/MOV/WEBM/MKV (and MP3/M4A/OGG/FLAC/AAC/OPUS) are now
   converted server-side to a mono 24 kHz WAV (first 30 s, configurable) with
   ffmpeg; a clear error is returned if ffmpeg is missing.
4. **Unhelpful TTS failures** — generation errors other than a missing package
   returned a bare 500. The API now logs the cause and returns a readable
   message (`503` if Chatterbox is not installed).
5. **Fragile frontend error handling** — non-JSON or missing `detail` responses
   crashed the UI instead of showing the message; upload accept-list now covers
   video/audio, not just `.wav`.
6. **Tests** — extended to cover uploads, delete behavior, developer API keys,
   developer TTS, and the segmented realtime WebSocket path.
7. **Corrupt WAV headers on converted uploads** — ffmpeg writes `0xFFFFFFFF`
   size fields when streaming WAV to a pipe (it cannot seek back), so strict
   parsers (Python's `wave`, some clients) misread the frame count. Converted
   files are now post-processed to patch the RIFF/data size fields; the saved
   reference is a fully valid WAV.

## What still needs fixing (open issues)

### High priority

- [ ] **Model weight download on first run** — `ChatterboxTTS.from_pretrained`
      pulls weights from Hugging Face. This needs internet the first time and
      can take minutes; nothing in the UI indicates this. Add a loading
      indicator/health state, and pre-download the model at startup or via a
      dedicated command.
- [ ] **Generated file growth** — every TTS call writes a WAV into
      `server/generated/` and never deletes it. Add retention (e.g. delete
      files older than 24 h, or return `FileResponse` with
      `background=BackgroundTask(os.unlink, path)`).
- [ ] **Verify TTS end-to-end** — no automated test generates audio (needs the
      model). Run `server/smoke_test.py reference.wav` once on the target
      machine to confirm the CUDA/PyTorch build and model download work.

### Medium priority

- [ ] **Reference quality** — for videos the reference is the *first* 30 s of
      audio, which may be silent or not contain the target speaker. Better:
      let the user pick a segment, or skip silence before sampling.
- [ ] **Long texts block the request** — TTS is synchronous; a 3000-character
      prompt ties up the HTTP request. For personal use this is acceptable; a
      background job + `GET /api/tts/{id}` would fix it.
- [ ] **Concurrency** — all TTS calls are serialized by a single model lock
      (intentional; the model is not thread-safe), but the server will accept
      unlimited queued requests. Add a small queue cap.

### Low priority / hardening

- [ ] **CORS wide open** (`allow_origins=["*"]`) — fine on localhost; restrict
      to `http://localhost:3000` before exposing the API.
- [ ] **Expose RunPod HTTP port 8000** — the local bridge expects a RunPod
      proxy URL like `https://8c5buydqo1yexy-8000.proxy.runpod.net`; add port
      8000 to the pod's exposed HTTP ports if that URL returns 404 or 502.
- [ ] **Upload validation** — `valid_wav()` only checks the WAV header; a
      truncated payload passes. Verify frames against the header
      (`getnframes()` × frame width vs actual size) when strictness matters.
      (The header size fields of converted uploads are now patched — the
      `getnframes()` → 2147483647 issue is resolved.)

The home page (`/`) links to `/clips` and `/calls`. The first dashboard, which needs
the FastAPI backend running, is at `/studio`.

## On-device voice test (`/phone-test`)

Runs Chatterbox entirely in the browser, with no RunPod. It downloads about
1.5 GB of public model files from Hugging Face once and stores them in the
browser's private file system (OPFS) in 32 MB steps, so an interrupted download
resumes. The same files can
be kept in the phone's Files app and loaded back without downloading. The chosen
video never leaves the device.

Browser storage belongs to one web address, so use a stable URL rather than a
per-deployment preview URL, or the model has to be fetched again.

- `lib/phone-voice.ts`: download, reading sound from video, and the stage order
- `lib/phone-store.ts`: saves the learned voice and each finished stage, so the
  page can continue after the phone closes it for using too much memory
- `public/voice-engine/worker.js`: runs one model stage, then is terminated so
  its memory is released. Weights are read from disk one tensor at a time, by
  relying on ONNX Runtime calling `subarray()` on its external data; re-check
  `DiskBytes` when upgrading `onnxruntime-web`
- `public/voice-engine/decoder_*.onnx`: generated by `tools/split_decoder.py`.
  The published decoder unrolls 10 diffusion steps and took over 5 minutes to
  load in a browser; the split version loops one step and loads in seconds.
  The byte ranges in `decoder.json` match the model revision pinned in
  `lib/phone-voice.ts`, so regenerate them if that revision changes.

The page needs HTTPS (or localhost) and does not work in Private Browsing.

## Home Screen app on RunPod Serverless (`/clips`)

Makes clips on a GPU that is only billed while it works. Voices are stored on the
phone and sent with each clip, so RunPod needs no storage.

- `serverless/` is the worker. Pushing a change there makes GitHub build the
  image with the model inside, make it speak on a CPU, and publish it to
  `ghcr.io/<owner>/voices-serverless:<commit>`. Point the RunPod template at the
  new tag to use it.
- `app/api/clips` starts and checks jobs. The RunPod key stays on the server. The
  endpoint ID is in `lib/clip-api.ts`.

| Variable | Purpose |
|----------|---------|
| `RUNPOD_API_KEY` | RunPod key that may run the endpoint |
| `APP_PASSCODE` | At least 8 characters. Without it the app refuses to run, because every clip costs credit |

## Prepared lines (`/lines`)

Sentences made in a cloned voice before a call. In the call, one tap plays them
at once, with no GPU. They are kept on the device with the voice, and deleted with it.

- Made on the same endpoint as `/clips`, or free on the phone with the engine
  from `/phone-test`. That page reloads between steps to give memory back.
- `lib/lines.ts` stores them. The page needs cross-origin isolation, which only a
  full page load can switch on, so the tabs are plain links.

## Live calls (`/calls` and `/call`)

A browser call between a recruiter and a candidate. It has a
live transcript, private reply suggestions, and typed replies in a cloned voice.

- `/calls` is the recruiter's page, behind the app passcode. `/call#<token>` is
  the candidate's link. It says that AI is used, and needs their agreement before
  the microphone or the connection opens.
- Sound goes directly between the browsers. `call-server/` is a Cloudflare Worker
  that introduces them and signs their links after asking `/api/calls` to check the passcode. It keeps nothing.
- `lib/call/segmenter.ts` finds turns and pauses on the recruiter's page. Each turn
  is sent to the Worker, which runs Whisper, then `gpt-oss-120b` for three replies.
  Both run on Cloudflare Workers AI, so there are no extra keys.
- Suggestions are never spoken by themselves. The recruiter taps, edits or ignores.
- On iPhones the recruiter's page plays the call through Web Audio, because Safari
  can go silent when an audio element and the transcript read the same sound.
- Each sentence is logged as a `call report` with state `spoken`: milliseconds of
  talking (`turn`), until it was text (`words`), until the GPU made it (`voice`), and
  from the end of talking until it was sent (`queue`). Never the words.
- The Worker logs a `call report` for each side (route, packets, sound level, how it
  is played). It holds no addresses or speech.
- With a cloned voice, the link appears only once a GPU is ready, so the recruiter
  does the waiting. The microphone is never sent: it becomes text, then the clone.
- `lib/call/voice-finder.ts` (RNNoise) decides whether a sound is a voice, because
  Whisper turns fan noise and silence into "Thank you.". What the clone repeats is
  recognised by Deepgram Nova-3 on Workers AI, and dropped if it is unsure. It uses
  about 473 of the 10,000 free neurons a day per minute of the recruiter's speech.
- One GPU job lasts the whole call, because RunPod may switch a worker off between
  jobs. `serverless/session.py` connects to the Worker, which passes sentences and
  sound between it and `lib/call/engine.ts`. The job ends when the call does, after a
  minute without the recruiter's page, after 15 quiet minutes, or after 2 hours.
- A reply that is not ready within 9 seconds is dropped, never spoken late.
- A call can also start with only prepared lines. A GPU is still looked for, and
  talking works once it is there.
- Typed replies are split into pieces so the first can play while the rest are made
  by Chatterbox. It stops when the candidate talks over it. Chatterbox is text to
  speech; live voice conversion would need another model feeding `Outgoing`.
- The outgoing sound is a replaceable track (`Call.setOutgoing`), so the cloned
  voice can take over from the microphone. It never touches the candidate's sound.

| Variable | Where | Purpose |
|----------|-------|---------|
| `CALL_SECRET` | Worker secret | Random, at least 32 characters. Signs the call links |
| `NEXT_PUBLIC_CALL_SERVER` | Optional, before building | `wss://` address of another Worker, for testing |
| `TURN_KEY_ID`, `TURN_KEY_TOKEN` | Worker secrets, optional | Cloudflare TURN relay for networks that block direct calls |
