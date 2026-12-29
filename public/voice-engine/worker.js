// Runs ONE stage of Chatterbox, then the page terminates this worker.
// Browser engine memory never shrinks while a worker lives, so one short-lived
// worker per stage keeps the peak at the largest stage instead of the sum.
const START = 6561
const STOP = 6562
const SILENCE = 4299
const LAYERS = 30

let ort
const say = text => postMessage({ type: 'progress', text })
const mb = bytes => Math.round(bytes / 1e6)

async function loadRuntime(gpu, threads) {
  ort = await import(gpu ? '/ort/ort.webgpu.bundle.min.mjs' : '/ort/ort.wasm.bundle.min.mjs')
  ort.env.wasm.wasmPaths = '/ort/'
  ort.env.wasm.numThreads = threads
}

const sessions = []
const files = []

// ONNX Runtime copies weights out one tensor at a time by calling subarray() on
// the buffer it is given. This stand-in reads each slice from disk on demand, so
// the weights are never held in memory a second time.
class DiskBytes extends Uint8Array {
  constructor(file, name) {
    super(0)
    this.file = file
    this.size = file.getSize()
    this.name = name.split('.')[0]
    this.total = 0
    this.reported = 0
  }
  get byteLength() { return this.size }
  get length() { return this.size }
  subarray(start, end) {
    // The caller copies each slice before asking for the next, so reuse one buffer;
    // fresh ones pile up faster than the browser collects them.
    const size = end - start
    if (!this.scratch || this.scratch.length < size) this.scratch = new Uint8Array(size)
    const out = new Uint8Array(this.scratch.buffer, 0, size)
    if (this.file.read(out, { at: start }) !== out.length) throw new Error('Model file is incomplete')
    this.total += size
    if (this.total - this.reported > 2e7) say(`Loading ${this.name}: ${mb(this.reported = this.total)} of ${mb(this.size)} MB`)
    return out
  }
}

async function openFile(name) {
  const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('voice-model-v1')
  const file = await (await dir.getFileHandle(name)).createSyncAccessHandle()
  files.push(file)
  return new DiskBytes(file, name)
}

async function open(graph, weights, name, options = {}) {
  const session = await ort.InferenceSession.create(graph, {
    executionProviders: ['wasm'],
    ...options,
    // Repacking weights for speed would keep a second copy of many of them.
    extra: { session: { disable_prepacking: '1' } },
    externalData: [{ path: name, data: weights }],
  })
  sessions.push(session)
  say(`Loaded ${name.split('.')[0]}`)
  while (files.length) files.pop().close()
  return session
}

async function openModel(name, options) {
  const graph = await openFile(`${name}.onnx`)
  return open(graph.subarray(0, graph.size).slice(), await openFile(`${name}.onnx_data`), `${name}.onnx_data`, options)
}

const pack = t => ({ type: t.type, data: t.data, dims: t.dims })
const unpack = t => new ort.Tensor(t.type, t.data, t.dims)

async function encode({ audio }) {
  say('Loading the listener')
  const session = await openModel('speech_encoder')
  say('Listening to the voice')
  const out = await session.run({ audio_values: new ort.Tensor('float32', audio, [1, audio.length]) })
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, pack(v)]))
}

function pick(logits, seen, { temperature, minP, penalty }) {
  let max = -Infinity
  for (const id of seen) logits[id] = logits[id] < 0 ? logits[id] * penalty : logits[id] / penalty
  for (let i = 0; i < logits.length; i++) if (logits[i] > max) max = logits[i]
  // min-p sampling: drop anything far less likely than the best option.
  const probs = new Float64Array(logits.length)
  let total = 0
  for (let i = 0; i < logits.length; i++) {
    const p = Math.exp((logits[i] - max) / temperature)
    if (p >= minP) total += probs[i] = p
  }
  let r = Math.random() * total
  let last = 0
  for (let i = 0; i < probs.length; i++) {
    if (!probs[i]) continue
    last = i
    r -= probs[i]
    if (r <= 0) return i
  }
  return last
}

async function speak({ ids, voice, gpu, maxTokens, sampling }) {
  say('Loading the speaker')
  const embed = await openModel('embed_tokens')
  const present = {}
  for (let i = 0; i < LAYERS; i++) for (const kv of ['key', 'value']) present[`present.${i}.${kv}`] = 'gpu-buffer'
  const lm = await openModel('language_model_q4', gpu
    // Speech memory grows every step, so pooled buffers would never be reused.
    ? { executionProviders: [{ name: 'webgpu', storageBufferCacheMode: 'lazyRelease' }], preferredOutputLocation: { ...present, logits: 'cpu' } }
    : {})

  const cond = voice.audio_features
  const width = cond.dims[2]
  let inputIds = ids
  let positions = ids.map((id, i) => (id >= START ? 0 : i - 1))
  let past = {}
  for (let i = 0; i < LAYERS; i++) for (const kv of ['key', 'value']) {
    past[`past_key_values.${i}.${kv}`] = new ort.Tensor('float32', new Float32Array(0), [1, 16, 0, 64])
  }
  const tokens = []
  const seen = new Set([START])
  let length = 0
  let stopped = false
  const started = performance.now()

  for (let step = 0; step < maxTokens; step++) {
    const { inputs_embeds } = await embed.run({
      input_ids: new ort.Tensor('int64', BigInt64Array.from(inputIds, BigInt), [1, inputIds.length]),
      position_ids: new ort.Tensor('int64', BigInt64Array.from(positions, BigInt), [1, positions.length]),
      exaggeration: new ort.Tensor('float32', new Float32Array([0.5]), [1]),
    })
    let embeds = inputs_embeds
    if (step === 0) {
      const joined = new Float32Array(cond.data.length + embeds.data.length)
      joined.set(cond.data)
      joined.set(embeds.data, cond.data.length)
      embeds = new ort.Tensor('float32', joined, [1, joined.length / width, width])
    }
    length += embeds.dims[1]
    const out = await lm.run({
      inputs_embeds: embeds,
      attention_mask: new ort.Tensor('int64', new BigInt64Array(length).fill(1n), [1, length]),
      ...past,
    })
    if (step === 0) say('First sound planned')
    const vocab = out.logits.dims[2]
    const next = pick(Float32Array.from(out.logits.data.subarray(out.logits.data.length - vocab)), seen, sampling)
    for (const t of Object.values(past)) t.dispose()
    past = {}
    for (const [name, t] of Object.entries(out)) {
      if (name.startsWith('present')) past[name.replace('present', 'past_key_values')] = t
    }
    if (next === STOP) { stopped = true; break }
    seen.add(next)
    if (next < START) tokens.push(next)
    inputIds = [next]
    positions = [step + 1]
    if (step % 10 === 9) {
      const rate = (step + 1) / ((performance.now() - started) / 1000)
      say(`Speaking: ${(tokens.length / 25).toFixed(1)}s of audio planned (${rate.toFixed(0)} tokens/s)`)
    }
  }
  return { tokens, stopped }
}

let config
async function openPiece(piece, options) {
  const graph = await fetch(`/voice-engine/decoder_${piece}.onnx`)
  if (!graph.ok) throw new Error(`Could not load decoder_${piece}.onnx`)
  return open(new Uint8Array(await graph.arrayBuffer()), await openFile(`decoder_${piece}.data`), `${piece}.data`, options)
}

const feed = (session, values) => Object.fromEntries(session.inputNames.map(n => {
  if (!values[n]) throw new Error(`Missing value for ${n}`)
  return [n, values[n]]
}))

async function decodeHead({ tokens, voice }) {
  say('Preparing the sound')
  const prompt = voice.audio_tokens.data
  const all = new BigInt64Array(prompt.length + tokens.length + 3).fill(BigInt(SILENCE))
  all.set(prompt)
  all.set(BigInt64Array.from(tokens, BigInt), prompt.length)
  const session = await openPiece('head')
  const out = await session.run(feed(session, {
    speech_tokens: new ort.Tensor('int64', all, [1, all.length]),
    speaker_embeddings: unpack(voice.speaker_embeddings),
    speaker_features: unpack(voice.speaker_features),
  }))
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, pack(v)]))
}

async function decodeSteps({ head, gpu }) {
  say('Loading the voice painter')
  const session = await openPiece('step', gpu ? { executionProviders: [{ name: 'webgpu', storageBufferCacheMode: 'simple' }, 'wasm'] } : {})
  const values = Object.fromEntries(Object.entries(head).map(([k, v]) => [k, unpack(v)]))
  let x = values[config.initial]
  for (let k = 0; k < config.steps; k++) {
    say(`Shaping the voice: step ${k + 1} of ${config.steps}`)
    const out = await session.run(feed(session, {
      ...values,
      [config.stepIn]: x,
      step: new ort.Tensor('int64', BigInt64Array.of(BigInt(k)), []),
    }))
    x = out[config.stepOut]
  }
  if (x.data.some(v => !Number.isFinite(v))) throw new Error('The engine produced invalid numbers')
  return pack(x)
}

async function decodeTail({ head, mel }) {
  say('Making the audio')
  const session = await openPiece('tail')
  const values = Object.fromEntries(Object.entries(head).map(([k, v]) => [k, unpack(v)]))
  const out = await session.run(feed(session, { ...values, [config.tailIn]: unpack(mel) }))
  return out[config.output].data
}

const stages = { encode, speak, decodeHead, decodeSteps, decodeTail }

onmessage = async ({ data: { stage, threads, ...args } }) => {
  try {
    await loadRuntime(Boolean(args.gpu), threads)
    if (stage.startsWith('decode')) config = await (await fetch('/voice-engine/decoder.json')).json()
    const result = await stages[stage](args)
    for (const session of sessions) await session.release().catch(() => {})
    postMessage({ type: 'done', result })
  } catch (error) {
    postMessage({ type: 'error', message: String(error?.message || error).slice(0, 600) })
  }
}
