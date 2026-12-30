import { Segmenter } from './segmenter'
import { transcribe } from './service'

type Events = {
  onStart: () => void
  onText: (text: string, state: 'talking' | 'paused' | 'done') => void
  onError: (message: string) => void
}

/** Listens to one side of the call and turns it into text. */
export class Ears {
  private source: MediaStreamAudioSourceNode
  private node: AudioWorkletNode
  private segmenter: Segmenter
  private running?: AbortController
  private text = ''
  // Finished turns are kept in order even if a later one is transcribed first.
  private finals = Promise.resolve()
  paused = false

  constructor(context: AudioContext, stream: MediaStream, private token: string, private events: Events) {
    this.source = context.createMediaStreamSource(stream)
    this.node = new AudioWorkletNode(context, 'listener', { numberOfOutputs: 0 })
    this.source.connect(this.node)
    this.segmenter = new Segmenter({
      onStart: () => { this.text = ''; events.onStart() },
      onPartial: (audio, paused) => void this.partial(audio, paused),
      onEnd: audio => {
        this.running?.abort()
        this.running = undefined
        const known = this.text
        const result = audio ? transcribe(token, audio) : Promise.resolve('')
        result.catch(() => undefined)
        this.finals = this.finals.then(async () => {
          try {
            events.onText(await result, 'done')
          } catch (error) {
            events.onText(known, 'done')
            events.onError(error instanceof Error ? error.message : String(error))
          }
        })
      },
    })
    this.node.port.onmessage = ({ data }) => { if (!this.paused) this.segmenter.push(data) }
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

  set quick(quick: boolean) { this.segmenter.quick = quick }

  setPaused(paused: boolean) {
    if (paused && !this.paused) this.segmenter.flush()
    this.paused = paused
  }

  close() {
    this.running?.abort()
    this.node.port.onmessage = null
    this.source.disconnect()
    this.node.disconnect()
  }
}
