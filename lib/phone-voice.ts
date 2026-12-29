// Runs Chatterbox entirely in the browser. The heavy work is in public/voice-engine/worker.js.
import { Tokenizer } from '@huggingface/tokenizers'
import decoder from '../public/voice-engine/decoder.json'

// Pinned: decoder.json holds byte offsets into this exact revision's weights.
const MODEL_BASE =
  process.env.NEXT_PUBLIC_MODEL_BASE ||
  'https://huggingface.co/onnx-community/chatterbox-ONNX/resolve/3cab09af388d3f02bba43443fce88c1f4525ac43'

// Earlier versions kept chunks here; they are moved to OPFS, not downloaded again.
const CACHE = 'voice-models-v2'
const DIRECTORY = 'voice-model-v1'
const CHUNK = 32 * 1024 * 1024
export const SAMPLE_RATE = 24000
const MAX_REFERENCE_SECONDS = 10

/** One model part: a byte range of a published file. Must match worker.js. */
type Part = { name: string; file: string; start: number; size: number }
const whole = (file: string, size: number): Part => ({ name: file, file: `onnx/${file}`, start: 0, size })
const piece = (name: 'head' | 'step' | 'tail'): Part => {
  // Each decoder part is one contiguous range, stored separately so that a
  // stage never has to open the full 534 MB file.
  const [[start, size]] = decoder.ranges[name]
  return { name: `decoder_${name}.data`, file: 'onnx/conditional_decoder.onnx_data', start, size }
}
const PARTS: Part[] = [
  whole('speech_encoder.onnx', 1184608),
  whole('speech_encoder.onnx_data', 591274880),
  whole('embed_tokens.onnx', 13286),
  whole('embed_tokens.onnx_data', 61640704),
  whole('language_model_q4.onnx', 227911),
  whole('language_model_q4.onnx_data', 353621248),
  piece('head'),
  piece('step'),
  piece('tail'),
]
export const TOTAL_BYTES = PARTS.reduce((sum, part) => sum + part.size, 0)

const DECODER_BYTES = 533970816
/** The files worth keeping in the Files app; the rest are tiny. */
export const BACKUP_FILES = [
  { file: 'speech_encoder.onnx_data', size: 591274880 },
  { file: 'conditional_decoder.onnx_data', size: DECODER_BYTES },
  { file: 'language_model_q4.onnx_data', size: 353621248 },
  { file: 'embed_tokens.onnx_data', size: 61640704 },
].map(entry => ({ ...entry, link: `${MODEL_BASE}/onnx/${entry.file}?download=true` }))

type PackedTensor = { type: string; data: Float32Array | BigInt64Array; dims: number[] }
type Packed = Record<string, PackedTensor>
export type Voice = Packed
export type Log = (text: string) => void

const url = (path: string) => `${MODEL_BASE}/${path}`
const chunkKey = (part: Part, index: number) => `/voice-model/${part.name}/${index}`
const chunksOf = (part: Part) =>
  Array.from({ length: Math.ceil(part.size / CHUNK) }, (_, index) => ({
    index, start: index * CHUNK, size: Math.min(CHUNK, part.size - index * CHUNK),
  }))

async function storedKeys(cache: Cache) {
  return new Set((await cache.keys()).map(request => new URL(request.url).pathname))
}

const directory = async () => (await navigator.storage.getDirectory()).getDirectoryHandle(DIRECTORY, { create: true })

/** Usable bytes of a part on disk. A half-written last chunk does not count. */
async function savedSize(dir: FileSystemDirectoryHandle, part: Part) {
  try {
    const { size } = await (await dir.getFileHandle(part.name)).getFile()
    return size === part.size ? size : Math.floor(size / CHUNK) * CHUNK
  } catch {
    return 0
  }
}

/** ready: usable now. onDevice: includes chunks from an older version still to be moved. */
export async function storedBytes() {
  const dir = await directory()
  const old = await storedKeys(await caches.open(CACHE))
  let ready = 0
  let onDevice = 0
  for (const part of PARTS) {
    const saved = await savedSize(dir, part)
    ready += saved
    onDevice += saved + chunksOf(part)
      .filter(chunk => chunk.start >= saved && old.has(chunkKey(part, chunk.index)))
      .reduce((sum, chunk) => sum + chunk.size, 0)
  }
  return { ready, onDevice }
}

function openStore() {
  const worker = new Worker('/voice-engine/store.js')
  let id = 0
  return {
    write: (part: Part, offset: number, chunk: ArrayBuffer) => new Promise<void>((resolve, reject) => {
      const current = ++id
      worker.onmessage = ({ data }) => {
        if (data.id === current) data.error ? reject(new Error(data.error)) : resolve()
      }
      worker.onerror = event => reject(new Error(event.message || 'Could not save the model'))
      worker.postMessage({ id: current, name: part.name, size: part.size, offset, chunk }, [chunk])
    }),
    close: () => worker.terminate(),
  }
}

async function fetchChunk(part: Part, start: number, size: number, onBytes: (received: number) => void) {
  for (let attempt = 0; ; attempt++) {
    try {
      const from = part.start + start
      const response = await fetch(url(part.file), { headers: { range: `bytes=${from}-${from + size - 1}` } })
      // A plain 200 means the range was ignored and the whole file is coming.
      if (response.status !== 206 && !(response.status === 200 && part.start === 0 && size === part.size)) {
        await response.body?.cancel()
        throw new Error(`Download failed (${response.status})`)
      }
      const data = new Uint8Array(size)
      let received = 0
      const reader = response.body!.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (received + value.length > size) throw new Error('Download returned too much data')
        data.set(value, received)
        received += value.length
        onBytes(received)
      }
      if (received !== size) throw new Error('Download was cut off')
      return data
    } catch (error) {
      if (attempt >= 4) {
        throw new Error(`${error instanceof Error ? error.message : error}. Your progress is saved; tap Finish setup.`)
      }
      await new Promise(resolve => setTimeout(resolve, 2000 * 2 ** attempt))
    }
  }
}

/** Fetches only what is missing, preferring files the user picked from their phone. */
export async function downloadModel(onProgress: (bytes: number) => void, files: File[] = []) {
  // Ask the browser not to evict the model; it may decline.
  await navigator.storage?.persist?.().catch(() => false)
  const cache = await caches.open(CACHE)
  const old = await storedKeys(cache)
  const dir = await directory()
  let { ready: finished } = await storedBytes()
  onProgress(finished)
  for (const part of PARTS) {
    // A new writer per part, so its used buffers are released along the way.
    const store = openStore()
    try {
      const saved = await savedSize(dir, part)
      const name = part.file.slice('onnx/'.length)
      const expected = part.file.endsWith('conditional_decoder.onnx_data') ? DECODER_BYTES : part.size
      // Size identifies a file even when the phone renamed it, e.g. "name 2".
      const local = files.find(file => file.size === expected && file.name.startsWith(name.split('.')[0]))
      for (const chunk of chunksOf(part)) {
        if (chunk.start < saved) continue
        const key = chunkKey(part, chunk.index)
        const from = part.start + chunk.start
        const older = old.has(key) ? await (await cache.match(key))?.arrayBuffer() : undefined
        const data = older?.byteLength === chunk.size
          ? older
          : local
            ? await local.slice(from, from + chunk.size).arrayBuffer()
            : (await fetchChunk(part, chunk.start, chunk.size, received => onProgress(finished + received))).buffer as ArrayBuffer
        await store.write(part, chunk.start, data)
        if (older) await cache.delete(key)
        finished += chunk.size
        onProgress(finished)
      }
    } finally {
      store.close()
    }
  }
}

export async function deleteModel() {
  await caches.delete(CACHE)
  await (await navigator.storage.getDirectory()).removeEntry(DIRECTORY, { recursive: true })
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
      const cache = await caches.open(CACHE)
      const saved = await cache.match(`/voice-model/${path}`)
      if (saved) return saved.json()
      const response = await fetch(url(path))
      if (!response.ok) throw new Error('Could not load the text reader. Check your connection.')
      const json = await response.json()
      await cache.put(`/voice-model/${path}`, new Response(JSON.stringify(json)))
      return json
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
    // Safari frees a stopped worker's memory a moment later, so wait before the next stage.
    const finish = (action: () => void) => { worker.terminate(); setTimeout(action, 1000) }
    worker.onmessage = ({ data }) => {
      if (data.type === 'progress') log(data.text)
      else if (data.type === 'done') finish(() => resolve(data.result as T))
      else finish(() => reject(new Error(data.message)))
    }
    worker.onerror = event => finish(() => reject(new Error(event.message || `The ${stage} stage crashed.`)))
    const threads = globalThis.crossOriginIsolated ? Math.min(4, Math.max(1, (navigator.hardwareConcurrency || 2) - 1)) : 1
    worker.postMessage({ stage, threads, ...args })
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

/** Work in progress. Saved after each stage so it can continue after a crash. */
export type Job = {
  text: string
  gpu: boolean
  tokens?: number[]
  head?: Packed
  mel?: PackedTensor
}

export async function speak(job: Job, voice: Voice, save: (job: Job) => Promise<unknown>, hooks: StageHooks) {
  if (!job.tokens) {
    const ids = await tokenize(job.text)
    const { tokens, stopped } = await timed<{ tokens: number[]; stopped: boolean }>(
      'Plan speech', 'speak',
      // 25 tokens are one second of audio; 20 seconds is plenty for the text limit.
      { ids, voice, maxTokens: 500, sampling: { temperature: 0.8, minP: 0.05, penalty: 1.2 } },
      job.gpu, hooks,
    )
    if (!tokens.length) throw new Error('The model produced no speech. Try again.')
    if (!stopped) hooks.log('Warning: speech hit the length limit, so the end may ramble.')
    job = { ...job, tokens }
    await save(job)
  }
  if (!job.head) {
    job = { ...job, head: await timed<Packed>('Prepare sound', 'decodeHead', { tokens: job.tokens, voice }, false, hooks) }
    await save(job)
  }
  if (!job.mel) {
    job = { ...job, mel: await timed<PackedTensor>('Shape voice', 'decodeSteps', { head: job.head }, job.gpu, hooks) }
    await save(job)
  }
  return timed<Float32Array>('Make audio', 'decodeTail', { head: job.head, mel: job.mel }, false, hooks)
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
