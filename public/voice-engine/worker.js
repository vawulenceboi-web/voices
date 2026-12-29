// Runs ONE stage of Chatterbox, then the page terminates this worker.
// Browser engine memory never shrinks while a worker lives, so one short-lived
// worker per stage keeps the peak at the largest stage instead of the sum.
const START = 6561
const STOP = 6562
const SILENCE = 4299
const LAYERS = 30

let ort
const say = text => postMessage({ type: 'progress', text })

async function loadRuntime(gpu, threads) {
  ort = await import(gpu ? '/ort/ort.webgpu.bundle.min.mjs' : '/ort/ort.wasm.bundle.min.mjs')
  ort.env.wasm.wasmPaths = '/ort/'
  ort.env.wasm.numThreads = threads
}

async function cached(url) {
  const hit = await (await caches.open('voice-models-v1')).match(url)
  if (!hit) throw new Error(`Model file missing from storage: ${url.split('/').pop()}`)
  return hit
}

async function open(graph, weights, name, options = {}) {
  const session = await ort.InferenceSession.create(graph, {
    executionProviders: ['wasm'],
    ...options,
    externalData: [{ path: name, data: weights }],
  })
  return session
}

async function openModel(base, name, options) {
  const graph = new Uint8Array(await (await cached(`${base}/onnx/${name}.onnx`)).arrayBuffer())
  const weights = new Uint8Array(await (await cached(`${base}/onnx/${name}.onnx_data`)).arrayBuffer())
  return open(graph, weights, `${name}.onnx_data`, options)
}

const pack = t => ({ type: t.type, data: t.data, dims: t.dims })
const unpack = t => new ort.Tensor(t.type, t.data, t.dims)

async function encode({ base, audio }) {
  say('Loading the listener')
  const session = await openModel(base, 'speech_encoder')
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

async function speak({ base, ids, voice, gpu, maxTokens, sampling }) {
  say('Loading the speaker')
  const embed = await openModel(base, 'embed_tokens')
  const present = {}
  for (let i = 0; i < LAYERS; i++) for (const kv of ['key', 'value']) present[`present.${i}.${kv}`] = 'gpu-buffer'
  const lm = await openModel(base, 'language_model_q4', gpu
    ? { executionProviders: ['webgpu'], preferredOutputLocation: { ...present, logits: 'cpu' } }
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
async function openPiece(base, piece, options) {
  const { ranges } = config
  const blob = await (await cached(`${base}/onnx/conditional_decoder.onnx_data`)).blob()
  const weights = new Uint8Array(ranges[piece].reduce((n, r) => n + r[1], 0))
  let at = 0
  for (const [start, size] of ranges[piece]) {
    weights.set(new Uint8Array(await blob.slice(start, start + size).arrayBuffer()), at)
    at += size
  }
  const graph = await fetch(`/voice-engine/decoder_${piece}.onnx`)
  if (!graph.ok) throw new Error(`Could not load decoder_${piece}.onnx`)
  return open(new Uint8Array(await graph.arrayBuffer()), weights, `${piece}.data`, options)
}

const feed = (session, values) => Object.fromEntries(session.inputNames.map(n => {
  if (!values[n]) throw new Error(`Missing value for ${n}`)
  return [n, values[n]]
}))

async function decodeHead({ base, tokens, voice }) {
  say('Preparing the sound')
  const prompt = voice.audio_tokens.data
  const all = new BigInt64Array(prompt.length + tokens.length + 3).fill(BigInt(SILENCE))
  all.set(prompt)
  all.set(BigInt64Array.from(tokens, BigInt), prompt.length)
  const session = await openPiece(base, 'head')
  const out = await session.run(feed(session, {
    speech_tokens: new ort.Tensor('int64', all, [1, all.length]),
    speaker_embeddings: unpack(voice.speaker_embeddings),
    speaker_features: unpack(voice.speaker_features),
  }))
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, pack(v)]))
}

async function decodeSteps({ base, head, gpu }) {
  say('Loading the voice painter')
  const session = await openPiece(base, 'step', gpu ? { executionProviders: ['webgpu', 'wasm'] } : {})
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

async function decodeTail({ base, head, mel }) {
  say('Making the audio')
  const session = await openPiece(base, 'tail')
  const values = Object.fromEntries(Object.entries(head).map(([k, v]) => [k, unpack(v)]))
  const out = await session.run(feed(session, { ...values, [config.tailIn]: unpack(mel) }))
  return out[config.output].data
}

const stages = { encode, speak, decodeHead, decodeSteps, decodeTail }

onmessage = async ({ data: { stage, threads, ...args } }) => {
  try {
    await loadRuntime(Boolean(args.gpu), threads)
    if (stage.startsWith('decode')) config = await (await fetch('/voice-engine/decoder.json')).json()
    postMessage({ type: 'done', result: await stages[stage](args) })
  } catch (error) {
    postMessage({ type: 'error', message: String(error?.message || error).slice(0, 600) })
  }
}
