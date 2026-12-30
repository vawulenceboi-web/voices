// Finds where someone starts, pauses and stops talking. No browser APIs, so it
// can be tested with recordings.
const FRAME_MS = 20
const PREROLL = 15
const START_FRAMES = 6
const PAUSE_FRAMES = 360 / FRAME_MS
const END_FRAMES = 800 / FRAME_MS
const QUICK_END_FRAMES = 560 / FRAME_MS
// In a long turn, a short breath is enough.
const QUICK_LONG_FRAMES = 5000 / FRAME_MS
const QUICK_LONG_END_FRAMES = 260 / FRAME_MS
const PARTIAL_FRAMES = 1200 / FRAME_MS
const FLOOR_FRAMES = 2400 / FRAME_MS
const MAX_FRAMES = 25_000 / FRAME_MS
const MIN_VOICED = 200 / FRAME_MS

export type SegmentEvents = {
  onStart: () => void
  /** Everything said so far in this turn. "paused" means a likely end of turn. */
  onPartial: (audio: Float32Array, paused: boolean) => void
  onEnd: (audio: Float32Array | null) => void
}

export class Segmenter {
  private floor = 0.002
  private recent: Float32Array[] = []
  private frames: Float32Array[] = []
  private loud = 0
  private quiet = 0
  private voiced = 0
  private sincePartial = 0
  private levels: number[] = []
  speaking = false

  /** `quick` ends turns sooner, for words that are about to be spoken again. */
  constructor(private events: SegmentEvents, public quick = false) {}

  push(frame: Float32Array) {
    let sum = 0
    for (const sample of frame) sum += sample * sample
    const level = Math.sqrt(sum / frame.length)
    // Once talking, softer sounds still count, so word endings are kept.
    const talking = level > Math.max(0.006, this.floor * (this.speaking ? 2.5 : 4))
    if (!talking) this.floor += (level - this.floor) * 0.05
    // Speech always has gaps. If even the quietest moment of the last few seconds
    // is loud, that is the room, not a voice.
    this.levels.push(level)
    if (this.levels.length > FLOOR_FRAMES) {
      this.levels.shift()
      this.floor = Math.max(this.floor, Math.min(...this.levels))
    }

    if (!this.speaking) {
      this.recent.push(frame)
      if (this.recent.length > PREROLL + START_FRAMES) this.recent.shift()
      this.loud = talking ? this.loud + 1 : Math.max(0, this.loud - 1)
      if (this.loud < START_FRAMES) return
      this.speaking = true
      this.frames = this.recent
      this.recent = []
      this.voiced = START_FRAMES
      this.quiet = this.sincePartial = 0
      this.events.onStart()
      return
    }

    this.frames.push(frame)
    this.sincePartial++
    this.quiet = talking ? 0 : this.quiet + 1
    if (talking) this.voiced++
    if (this.frames.length >= MAX_FRAMES) return this.finish()
    const end = !this.quick ? END_FRAMES : this.frames.length > QUICK_LONG_FRAMES ? QUICK_LONG_END_FRAMES : QUICK_END_FRAMES
    if (this.quiet >= end) return this.finish()
    if (this.quiet === PAUSE_FRAMES) return this.partial(true)
    if (this.sincePartial >= PARTIAL_FRAMES && !this.quiet) this.partial(false)
  }

  flush() { if (this.speaking) this.finish() }

  private partial(paused: boolean) {
    this.sincePartial = 0
    if (this.voiced >= MIN_VOICED) this.events.onPartial(this.audio(), paused)
  }

  private finish() {
    // A cough or a click is a start with too little voice in it.
    const audio = this.voiced >= MIN_VOICED ? this.audio() : null
    this.speaking = false
    this.frames = []
    this.loud = 0
    this.events.onEnd(audio)
  }

  private audio() {
    const out = new Float32Array(this.frames.length * this.frames[0].length)
    this.frames.forEach((frame, index) => out.set(frame, index * frame.length))
    return out
  }
}
