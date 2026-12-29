// Runs Chatterbox entirely in the browser. The heavy work is in public/voice-engine/worker.js.
import { Tokenizer } from '@huggingface/tokenizers'

// Pinned: decoder.json holds byte offsets into this exact revision's weights.
const MODEL_BASE =
  process.env.NEXT_PUBLIC_MODEL_BASE ||
  'https://huggingface.co/onnx-community/chatterbox-ONNX/resolve/3cab09af388d3f02bba43443fce88c1f4525ac43'

const CACHE = 'voice-models-v1'
export const SAMPLE_RATE = 24000
const MAX_REFERENCE_SECONDS = 10

const FILES: [path: string, bytes: number][] = [
  ['onnx/speech_encoder.onnx', 1184608],
  ['onnx/speech_encoder.onnx_data', 591274880],
  ['onnx/embed_tokens.onnx', 13286],
  ['onnx/embed_tokens.onnx_data', 61640704],
  ['onnx/language_model_q4.onnx', 227911],
  ['onnx/language_model_q4.onnx_data', 353621248],
  ['onnx/conditional_decoder.onnx_data', 533970816],
]
export const TOTAL_BYTES = FILES.reduce((sum, [, bytes]) => sum + bytes, 0)

type PackedTensor = { type: string; data: Float32Array | BigInt64Array; dims: number[] }
type Packed = Record<string, PackedTensor>
export type Voice = Packed
export type Log = (text: string) => void

const url = (path: string) => `${MODEL_BASE}/${path}`

export async function modelIsDownloaded() {
  const cache = await caches.open(CACHE)
  const hits = await Promise.all(FILES.map(([path]) => cache.match(url(path))))
  return hits.every(Boolean)
}

export async function downloadModel(onProgress: (bytes: number) => void) {
  // Ask the browser not to evict 1.5 GB of model files; it may decline.
  await navigator.storage?.persist?.().catch(() => false)
  const cache = await caches.open(CACHE)
  let finished = 0
  for (const [path, bytes] of FILES) {
    if (!(await cache.match(url(path)))) {
      const response = await fetch(url(path))
      if (!response.ok || !response.body) throw new Error(`Download failed (${response.status}) for ${path}`)
      let received = 0
      const counted = response.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            received += chunk.byteLength
            onProgress(finished + received)
            controller.enqueue(chunk)
          },
          flush() {
            // Erroring here stops an incomplete file from being stored.
            if (received !== bytes) throw new Error(`Incomplete download for ${path}. Please try again.`)
          },
        }),
      )
      await cache.put(url(path), new Response(counted, { headers: { 'content-type': 'application/octet-stream' } }))
    }
    finished += bytes
    onProgress(finished)
  }
}

export async function deleteModel() {
  await caches.delete(CACHE)
}

function toMono(buffer: AudioBuffer) {
  const mono = new Float32Array(buffer.length)
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const data = buffer.getChannelData(c)
    for (let i = 0; i < mono.length; i++) mono[i] += data[i] / buffer.numberOfChannels
  }
  return mono
}

async function resample(chunks: { buffer: AudioBuffer; timestamp: number }[], seconds: number) {
  const context = new OfflineAudioContext(1, Math.max(1, Math.ceil(seconds * SAMPLE_RATE)), SAMPLE_RATE)
  for (const { buffer, timestamp } of chunks) {
    const source = context.createBufferSource()
    source.buffer = buffer
    source.connect(context.destination)
    source.start(Math.max(0, timestamp))
  }
  return toMono(await context.startRendering())
}

async function decodeWithDemuxer(file: File) {
  const { ALL_FORMATS, AudioBufferSink, BlobSource, Input } = await import('mediabunny')
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) })
  // iPhone videos can carry an extra spatial track that browsers cannot decode.
  for (const track of await input.getAudioTracks()) {
    if (!(await track.canDecode())) continue
    const chunks: { buffer: AudioBuffer; timestamp: number }[] = []
    let end = 0
    for await (const chunk of new AudioBufferSink(track).buffers(0, 60)) {
      chunks.push(chunk)
      end = chunk.timestamp + chunk.duration
    }
    if (chunks.length) return resample(chunks, end)
  }
  throw new Error('No readable sound in this file.')
}

/** Drops leading silence and keeps the first few seconds, as mono 24 kHz. */
function trimReference(audio: Float32Array) {
  const frame = SAMPLE_RATE / 50
  let peak = 0
  const levels: number[] = []
  for (let i = 0; i + frame <= audio.length; i += frame) {
    let sum = 0
    for (let j = i; j < i + frame; j++) sum += audio[j] * audio[j]
    levels.push(Math.sqrt(sum / frame))
    peak = Math.max(peak, levels[levels.length - 1])
  }
  if (peak < 0.005) throw new Error('This file is silent, or too quiet to use.')
  const first = levels.findIndex(level => level > peak * 0.05)
  const last = levels.findLastIndex(level => level > peak * 0.05)
  const start = Math.max(0, first - 3) * frame
  const end = Math.min(audio.length, (last + 6) * frame, start + MAX_REFERENCE_SECONDS * SAMPLE_RATE)
  if (end - start < 3 * SAMPLE_RATE) throw new Error('Need at least 3 seconds of talking. 10 seconds works best.')
  return audio.slice(start, end)
}

export async function extractReference(file: File, log: Log) {
  let audio: Float32Array
  try {
    audio = await decodeWithDemuxer(file)
    log('Sound read from file')
  } catch (error) {
    log(`Reader 1 could not open it (${error instanceof Error ? error.message : error}); trying reader 2`)
    if (file.size > 300e6) throw new Error('Could not read this file. Try a shorter video.')
    try {
      const context = new OfflineAudioContext(1, 1, SAMPLE_RATE)
      audio = toMono(await context.decodeAudioData(await file.arrayBuffer()))
    } catch {
      throw new Error('This phone cannot read the sound in that file. Try an MP4, MOV, M4A, MP3 or WAV.')
    }
  }
  return trimReference(audio)
}

// Same clean-up the Chatterbox server applies before reading text aloud.
export function normalizeText(text: string) {
  let out = text.trim().split(/\s+/).join(' ')
  if (!out) return out
  out = out[0].toUpperCase() + out.slice(1)
  const swaps: [string, string][] = [
    ['...', ', '], ['…', ', '], [':', ','], [' - ', ', '], [';', ', '], ['—', '-'], ['–', '-'],
    [' ,', ','], ['“', '"'], ['”', '"'], ['‘', "'"], ['’', "'"],
  ]
  for (const [from, to] of swaps) out = out.replaceAll(from, to)
  out = out.trimEnd()
  return /[.!?,-]$/.test(out) ? out : `${out}.`
}

let tokenizer: Promise<Tokenizer> | undefined
function getTokenizer() {
  tokenizer ??= Promise.all(
    ['tokenizer.json', 'tokenizer_config.json'].map(async path => {
      const response = await fetch(url(path))
      if (!response.ok) throw new Error('Could not load the text reader. Check your connection.')
      return response.json()
    }),
  ).then(([json, config]) => new Tokenizer(json, config))
  tokenizer.catch(() => { tokenizer = undefined })
  return tokenizer
}

export async function tokenize(text: string) {
  return (await getTokenizer()).encode(normalizeText(text)).ids
}

function runStage<T>(stage: string, args: Record<string, unknown>, log: Log) {
  return new Promise<T>((resolve, reject) => {
    const worker = new Worker('/voice-engine/worker.js', { type: 'module' })
    const finish = (action: () => void) => { worker.terminate(); action() }
    worker.onmessage = ({ data }) => {
      if (data.type === 'progress') log(data.text)
      else if (data.type === 'done') finish(() => resolve(data.result as T))
      else finish(() => reject(new Error(data.message)))
    }
    worker.onerror = event => finish(() => reject(new Error(event.message || `The ${stage} stage crashed.`)))
    const threads = globalThis.crossOriginIsolated ? Math.min(4, Math.max(1, (navigator.hardwareConcurrency || 2) - 1)) : 1
    worker.postMessage({ stage, threads, base: MODEL_BASE, ...args })
  })
}

export type StageHooks = {
  log: Log
  onStage: (name: string) => void
  onStageDone: (name: string, seconds: number, device: string) => void
}

async function timed<T>(name: string, stage: string, args: Record<string, unknown>, gpu: boolean, hooks: StageHooks) {
  const attempt = async (useGpu: boolean) => {
    const device = useGpu ? 'GPU' : 'CPU'
    hooks.onStage(`${name} (${device})`)
    const started = performance.now()
    const result = await runStage<T>(stage, { ...args, gpu: useGpu }, hooks.log)
    hooks.onStageDone(name, (performance.now() - started) / 1000, device)
    return result
  }
  if (!gpu) return attempt(false)
  try {
    return await attempt(true)
  } catch (error) {
    hooks.log(`GPU failed: ${error instanceof Error ? error.message : error}. Retrying on CPU.`)
    return attempt(false)
  }
}

export function learnVoice(audio: Float32Array, hooks: StageHooks) {
  return timed<Voice>('Learn voice', 'encode', { audio }, false, hooks)
}

export async function speak(text: string, voice: Voice, gpu: boolean, hooks: StageHooks) {
  const ids = await tokenize(text)
  const { tokens, stopped } = await timed<{ tokens: number[]; stopped: boolean }>(
    'Plan speech', 'speak',
    // 25 tokens are one second of audio; 20 seconds is plenty for the text limit.
    { ids, voice, maxTokens: 500, sampling: { temperature: 0.8, minP: 0.05, penalty: 1.2 } },
    gpu, hooks,
  )
  if (!tokens.length) throw new Error('The model produced no speech. Try again.')
  if (!stopped) hooks.log('Warning: speech hit the length limit, so the end may ramble.')
  const head = await timed<Packed>('Prepare sound', 'decodeHead', { tokens, voice }, false, hooks)
  const mel = await timed<PackedTensor>('Shape voice', 'decodeSteps', { head }, gpu, hooks)
  return timed<Float32Array>('Make audio', 'decodeTail', { head, mel }, false, hooks)
}

export function toWav(samples: Float32Array) {
  const view = new DataView(new ArrayBuffer(44 + samples.length * 2))
  const text = (at: number, value: string) => [...value].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)))
  text(0, 'RIFF'); view.setUint32(4, 36 + samples.length * 2, true); text(8, 'WAVEfmt ')
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true)
  view.setUint32(24, SAMPLE_RATE, true); view.setUint32(28, SAMPLE_RATE * 2, true)
  view.setUint16(32, 2, true); view.setUint16(34, 16, true)
  text(36, 'data'); view.setUint32(40, samples.length * 2, true)
  samples.forEach((s, i) => view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, s)) * 32767, true))
  return new Blob([view.buffer], { type: 'audio/wav' })
}
