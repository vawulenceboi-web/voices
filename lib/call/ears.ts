import { Segmenter } from './segmenter'
import { transcribe, transcribeSurely } from './service'
import { VoiceFinder } from './voice-finder'

// Clear speech scored 0.97 and more; two people at once scored 0.76.
const SURE = 0.8

type Events = {
  onStart: () => void
  onText: (text: string, state: 'talking' | 'paused' | 'done', took?: { turn: number; words: number }) => void
  onError: (message: string) => void
  /** Something was said, but not clearly enough to repeat. */
  onUnsure?: () => void
}

/** Listens to one side of the call and turns it into text. */
export class Ears {
  private source: MediaStreamAudioSourceNode
  private node: AudioWorkletNode
  private segmenter: Segmenter
  private running?: AbortController
  private text = ''
  private finder?: VoiceFinder
  private closed = false
  private early?: Promise<string>
  // Finished turns are kept in order even if a later one is transcribed first.
  private finals = Promise.resolve()
  paused = false

  constructor(context: AudioContext, stream: MediaStream, private token: string, private events: Events, private exact = false) {
    // Without it, loudness still decides.
    void VoiceFinder.load().then(finder => { if (this.closed) finder.close(); else this.finder = finder }).catch(() => undefined)
    this.source = context.createMediaStreamSource(stream)
    this.node = new AudioWorkletNode(context, 'listener', { numberOfOutputs: 0 })
    this.source.connect(this.node)
    this.segmenter = new Segmenter({
      onStart: () => { this.text = ''; this.early = undefined; events.onStart() },
      onPartial: (audio, paused) => {
        if (!this.exact) return void this.partial(audio, paused)
        // Most pauses are the end, so the words are already here when it is certain.
        this.early = this.sure(audio)
        this.early.catch(() => undefined)
      },
      onEnd: (audio, heard) => {
        this.running?.abort()
        this.running = undefined
        const known = this.text
        const early = heard ? this.early : undefined
        const ended = performance.now()
        const turn = Math.round((audio?.length ?? 0) / 16)
        const result = !audio ? Promise.resolve('') : this.exact ? early ?? this.sure(audio) : transcribe(token, audio)
        result.catch(() => undefined)
        this.finals = this.finals.then(async () => {
          try {
            events.onText(await result, 'done', { turn, words: Math.round(performance.now() - ended) })
          } catch (error) {
            events.onText(this.exact ? '' : known, 'done')
            events.onError(error instanceof Error ? error.message : String(error))
          }
        })
      },
    }, exact, exact)
    this.node.port.onmessage = ({ data }) => { if (!this.paused) this.segmenter.push(data.frame, this.finder?.chance(data.full)) }
  }

  get speaking() { return this.segmenter.speaking }

  private async partial(audio: Float32Array, paused: boolean) {
    // While one is running, only a pause is worth starting over for.
    if (this.running && !paused) return
    this.running?.abort()
    const current = this.running = new AbortController()
    try {
      const text = await transcribe(this.token, audio, current.signal)
      if (this.running !== current) return
      this.text = text
      this.events.onText(text, paused ? 'paused' : 'talking')
    } catch { /* the next pass covers it */ } finally {
      if (this.running === current) this.running = undefined
    }
  }

  /** For words that will be spoken again: nothing rather than a guess. */
  private async sure(audio: Float32Array) {
    const { text, confidence } = await transcribeSurely(this.token, audio)
    if (!text || confidence >= SURE) return text
    this.events.onUnsure?.()
    return ''
  }

  setPaused(paused: boolean) {
    if (paused && !this.paused) this.segmenter.flush()
    this.paused = paused
  }

  close() {
    this.closed = true
    this.finder?.close()
    this.finder = undefined
    this.running?.abort()
    this.node.port.onmessage = null
    this.source.disconnect()
    this.node.disconnect()
  }
}
