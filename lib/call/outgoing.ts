import { changePace, loadPace } from '@/lib/pace'
import { pieces } from './pieces'

export type VoiceState = 'idle' | 'preparing' | 'speaking'
// The microphone comes back after this, rather than leaving the candidate in silence.
const FIRST_PIECE_MS = 20_000
const NEXT_PIECE_MS = 8_000
type Make = (text: string, signal: AbortSignal) => Promise<ArrayBuffer>

/** The clone stopped part way; `heard` is what the candidate got. */
export class SpeechError extends Error {
  constructor(message: string, readonly heard: string) { super(message) }
}

const inTime = <T,>(work: Promise<T>, ms: number) => {
  let timer: ReturnType<typeof setTimeout>
  return Promise.race([work, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('The cloned voice is taking too long. Use your microphone.')), ms)
  })]).finally(() => clearTimeout(timer))
}

/**
 * Everything the candidate hears: the microphone, or typed text in the cloned
 * voice (Chatterbox is text to speech). The candidate's own sound never enters
 * this graph. Live voice conversion would be another source feeding "out".
 */
export class Outgoing {
  private out: MediaStreamAudioDestinationNode
  private microphone: GainNode
  private monitor: GainNode
  private current?: { cancel: AbortController; gain: GainNode; sources: AudioBufferSourceNode[] }
  readonly track: MediaStreamTrack

  constructor(private context: AudioContext, microphone: MediaStreamTrack, private make: Make, private onState: (state: VoiceState) => void) {
    this.out = context.createMediaStreamDestination()
    this.track = this.out.stream.getAudioTracks()[0]
    this.microphone = context.createGain()
    context.createMediaStreamSource(new MediaStream([microphone])).connect(this.microphone).connect(this.out)
    // Lets the recruiter hear the clone too, quietly.
    this.monitor = context.createGain()
    this.monitor.gain.value = 0.4
    this.monitor.connect(context.destination)
  }

  get speaking() { return Boolean(this.current) }

  /** Resolves with the text the candidate actually heard. */
  async speak(text: string) {
    this.stop()
    const parts = pieces(text)
    const run = this.current = { cancel: new AbortController(), gain: this.context.createGain(), sources: [] as AudioBufferSourceNode[] }
    const { signal } = run.cancel
    run.gain.connect(this.out)
    run.gain.connect(this.monitor)
    this.onState('preparing')
    const heard: string[] = []
    const pace = loadPace()
    let next = 0
    const request = (index: number) => {
      const audio = this.make(parts[index], signal).then(data => this.context.decodeAudioData(data)).then(sound => this.atPace(sound, pace))
      audio.catch(() => undefined)
      return audio
    }
    const waiting = parts.slice(0, 2).map((_, index) => request(index))
    const ends: Promise<void>[] = []
    try {
      for (let index = 0; index < parts.length; index++) {
        // Later pieces are made while the one before is still playing.
        const playing = Math.max(0, next - this.context.currentTime) * 1000
        const audio = await inTime(waiting[index], index ? playing + NEXT_PIECE_MS : FIRST_PIECE_MS)
        if (signal.aborted) break
        if (index + 2 < parts.length) waiting.push(request(index + 2))
        const source = this.context.createBufferSource()
        source.buffer = audio
        source.connect(run.gain)
        const at = Math.max(this.context.currentTime + 0.02, next)
        if (index === 0) {
          this.microphone.gain.setTargetAtTime(0, this.context.currentTime, 0.02)
          this.onState('speaking')
        }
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
    run.gain.gain.setTargetAtTime(0, this.context.currentTime, 0.015)
    run.sources.forEach(source => { try { source.stop(this.context.currentTime + 0.1) } catch { /* already over */ } })
    this.finish(run)
  }

  private finish(run: NonNullable<typeof this.current>) {
    this.current = undefined
    setTimeout(() => run.gain.disconnect(), 200)
    this.microphone.gain.setTargetAtTime(1, this.context.currentTime, 0.02)
    this.onState('idle')
  }
}
