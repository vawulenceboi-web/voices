/** Plays the recruiter's cloned voice on the candidate's page, piece after piece. */
export class ClipPlayer {
  private next = 0
  private playing = new Set<AudioBufferSourceNode>()

  /** Must be made inside a tap, or iPhones keep it silent. */
  constructor(private context = new AudioContext()) {
    this.wake()
    context.addEventListener('statechange', this.wake)
    document.addEventListener('visibilitychange', this.wake)
    document.addEventListener('click', this.wake)
  }

  /** For the logs: how many pieces came, and whether they could be heard. */
  count = 0
  get state() { return this.context.state }

  /** Seconds of sound still to play. */
  get left() { return Math.max(0, this.next - this.context.currentTime) }

  private wake = () => { if (this.context.state !== 'running' && this.context.state !== 'closed') void this.context.resume().catch(() => undefined) }

  play(samples: Int16Array, rate: number) {
    if (!samples.length) return
    this.count++
    this.wake()
    const sound = this.context.createBuffer(1, samples.length, rate)
    const channel = sound.getChannelData(0)
    samples.forEach((sample, index) => { channel[index] = sample / 32768 })
    const source = this.context.createBufferSource()
    source.buffer = sound
    source.connect(this.context.destination)
    const at = Math.max(this.context.currentTime + 0.05, this.next)
    source.start(at)
    this.next = at + sound.duration
    this.playing.add(source)
    source.onended = () => this.playing.delete(source)
  }

  stop() {
    this.playing.forEach(source => { try { source.stop() } catch { /* already over */ } })
    this.playing.clear()
    this.next = 0
  }

  close() {
    this.stop()
    document.removeEventListener('visibilitychange', this.wake)
    document.removeEventListener('click', this.wake)
    void this.context.close()
  }
}
