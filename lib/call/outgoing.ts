import { changePace, loadPace } from '@/lib/pace'
import { pieces } from './pieces'

export type VoiceState = 'idle' | 'preparing' | 'speaking'
type Make = (text: string, signal: AbortSignal) => Promise<ArrayBuffer>
/** Milliseconds: talking, turned into words, made by the GPU, and all of it until it was sent. */
export type Times = { turn: number; words: number; voice: number; queue: number }
/** The candidate's end of the cloned voice. */
export type Voice = {
  /** Sends one piece, played after any piece before it. */
  play: (samples: Float32Array, rate: number) => Promise<void>
  stop: () => void
  /** Keeps the microphone away from the candidate. */
  hold: (on: boolean) => void
  /** Whether the candidate should see the call as connected. */
  ready: (on: boolean) => void
  /** For the logs, to find out why a sentence was late. */
  times: (times: Times) => void
}
export type Prepared = { parts: string[]; made: Promise<AudioBuffer>[]; cancel: AbortController; started?: () => void }

// The recruiter is told after this, rather than leaving the candidate in silence.
// Words that arrive much later than they were said only confuse the other person.
const FIRST_PIECE_MS = 9_000
const NEXT_PIECE_MS = 8_000

/** The clone stopped part way; `heard` is what the candidate got. */
export class SpeechError extends Error {
  constructor(message: string, readonly heard: string) { super(message) }
}

const inTime = <T,>(work: Promise<T>, ms: number) => {
  let timer: ReturnType<typeof setTimeout>
  return Promise.race([work, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('The cloned voice is taking too long, so the candidate did not hear that.')), ms)
  })]).finally(() => clearTimeout(timer))
}

/**
 * Text in the cloned voice (Chatterbox is text to speech). It is sent as data
 * and played by the candidate's page: iPhones can send nothing at all from a
 * Web Audio track. The same pieces run here silently, to know what was heard.
 */
export class Outgoing {
  private monitor: GainNode
  private current?: { cancel: AbortController; gain: GainNode; sources: AudioBufferSourceNode[] }
  /** Talking in the cloned voice: the microphone is never sent. */
  private held = false

  constructor(private context: AudioContext, private voice: Voice, private make: Make, private onState: (state: VoiceState) => void) {
    // Lets the recruiter hear the clone too, quietly.
    this.monitor = context.createGain()
    this.monitor.gain.value = 0.4
    this.monitor.connect(context.destination)
  }

  get speaking() { return Boolean(this.current) }

  hold(on: boolean) {
    this.held = on
    // The open microphone would hear it and say it again.
    this.monitor.gain.value = on ? 0 : 0.4
    if (on || !this.current) this.voice.hold(on)
  }

  /** Starts making a reply, which can be while another is still being spoken. */
  prepare(text: string): Prepared {
    const prepared: Prepared = { parts: pieces(text), made: [], cancel: new AbortController() }
    this.request(prepared)
    return prepared
  }

  /** A line whose sound already exists, so it needs no GPU. */
  recorded(text: string, samples: Float32Array, rate: number): Prepared {
    const sound = this.context.createBuffer(1, samples.length, rate)
    sound.getChannelData(0).set(samples)
    return { parts: [text], made: [Promise.resolve(this.atPace(sound, loadPace()))], cancel: new AbortController() }
  }

  private request({ parts, made, cancel }: Prepared) {
    const pace = loadPace()
    const audio = this.make(parts[made.length], cancel.signal).then(data => this.context.decodeAudioData(data)).then(sound => this.atPace(sound, pace))
    const timely = made.length ? audio : inTime(audio, FIRST_PIECE_MS)
    timely.catch(() => undefined)
    made.push(timely)
  }

  /** Resolves with the text the candidate actually heard. */
  async speak(prepared: Prepared) {
    this.stop()
    const { parts, made, cancel } = prepared
    const { signal } = cancel
    if (signal.aborted) return ''
    const run = this.current = { cancel, gain: this.context.createGain(), sources: [] as AudioBufferSourceNode[] }
    run.gain.connect(this.monitor)
    this.onState('preparing')
    const heard: string[] = []
    let next = 0
    while (made.length < Math.min(2, parts.length)) this.request(prepared)
    const ends: Promise<void>[] = []
    try {
      for (let index = 0; index < parts.length; index++) {
        // Later pieces are made while the one before is still playing.
        const playing = Math.max(0, next - this.context.currentTime) * 1000
        const audio = await (index ? inTime(made[index], playing + NEXT_PIECE_MS) : made[index])
        if (signal.aborted) break
        if (index + 2 < parts.length) this.request(prepared)
        if (index === 0) this.voice.hold(true)
        await this.voice.play(audio.getChannelData(0), audio.sampleRate)
        if (signal.aborted) break
        if (index === 0) { this.onState('speaking'); prepared.started?.() }
        const source = this.context.createBufferSource()
        source.buffer = audio
        source.connect(run.gain)
        const at = Math.max(this.context.currentTime + 0.05, next)
        source.start(at)
        next = at + audio.duration
        run.sources.push(source)
        ends.push(new Promise(resolve => {
          source.onended = () => { if (!signal.aborted) heard.push(parts[index]); resolve() }
          signal.addEventListener('abort', () => {
            // Count a piece as heard if most of it was.
            if (!heard.includes(parts[index]) && this.context.currentTime - at > audio.duration * 0.6) heard.push(parts[index])
            resolve()
          }, { once: true })
        }))
      }
      await Promise.all(ends)
    } catch (error) {
      if (!signal.aborted) {
        // Let the words already playing finish.
        await Promise.all(ends)
        if (!signal.aborted) {
          const message = error instanceof Error ? error.message : String(error)
          run.cancel.abort()
          throw new SpeechError(message, heard.join(' '))
        }
      }
    } finally {
      if (this.current === run) this.finish(run)
    }
    return heard.join(' ')
  }

  private atPace(sound: AudioBuffer, pace: number) {
    if (pace === 1) return sound
    const samples = changePace(sound.getChannelData(0), sound.sampleRate, pace)
    const changed = this.context.createBuffer(1, samples.length, sound.sampleRate)
    changed.getChannelData(0).set(samples)
    return changed
  }

  /** Goes quiet within a few hundredths of a second. */
  stop() {
    const run = this.current
    if (!run) return
    run.cancel.abort()
    this.voice.stop()
    run.gain.gain.setTargetAtTime(0, this.context.currentTime, 0.015)
    run.sources.forEach(source => { try { source.stop(this.context.currentTime + 0.1) } catch { /* already over */ } })
    this.finish(run)
  }

  private finish(run: NonNullable<typeof this.current>) {
    this.current = undefined
    setTimeout(() => {
      run.gain.disconnect()
      // A new reply may already be speaking.
      if (!this.current && !this.held) this.voice.hold(false)
    }, 200)
    this.onState('idle')
  }
}
