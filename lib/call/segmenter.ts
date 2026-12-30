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
// Someone waits to hear these words, whatever noise follows them.
const QUICK_MAX_FRAMES = 12_000 / FRAME_MS
const MIN_VOICED = 200 / FRAME_MS
// How sure the voice finder must be, to start and to carry on.
const VOICE_START = 0.6
const VOICE_STAY = 0.3
// Someone further from the microphone than its owner is quieter than this share of them.
const FAR = 0.3
// Sound this much quieter than the turn itself is someone else, or the end of it.
const BEHIND = 0.2
// After this many quiet turns in a row the owner has probably moved away.
const FAR_TURNS = 3

export type SegmentEvents = {
  onStart: () => void
  /** Everything said so far in this turn. "paused" means a likely end of turn. */
  onPartial: (audio: Float32Array, paused: boolean) => void
  /** Null if it was not worth hearing. `heard` means nothing was said since the last "paused". */
  onEnd: (audio: Float32Array | null, heard: boolean) => void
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
  private loudness: number[] = []
  private peak = 0
  private owner = 0
  private far = 0
  speaking = false

  /** `quick` ends turns sooner, for words that are about to be spoken again. */
  constructor(private events: SegmentEvents, public quick = false, private nearOnly = false) {}

  /** `voice` is how likely the frame holds a voice, if known. */
  push(frame: Float32Array, voice = 1) {
    let sum = 0
    for (const sample of frame) sum += sample * sample
    const level = Math.sqrt(sum / frame.length)
    // Once talking, softer sounds still count, so word endings are kept.
    // A voice in the background must not keep the owner's turn open.
    const behind = this.nearOnly && this.speaking ? this.peak * BEHIND : 0
    const talking = level > Math.max(0.006, behind, this.floor * (this.speaking ? 2.5 : 4)) && voice > (this.speaking ? VOICE_STAY : VOICE_START)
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
      this.loudness = [level]
      this.peak = level
      this.quiet = this.sincePartial = 0
      this.events.onStart()
      return
    }

    this.frames.push(frame)
    this.sincePartial++
    this.quiet = talking ? 0 : this.quiet + 1
    if (talking) {
      this.voiced++
      this.loudness.push(level)
      // Follows the usual loudness, so one shout does not hide what comes next.
      this.peak += (level - this.peak) * (level > this.peak ? 0.3 : 0.02)
    }
    if (this.frames.length >= (this.quick ? QUICK_MAX_FRAMES : MAX_FRAMES)) return this.finish()
    const end = !this.quick ? END_FRAMES : this.frames.length > QUICK_LONG_FRAMES ? QUICK_LONG_END_FRAMES : QUICK_END_FRAMES
    if (this.quiet >= end) return this.finish()
    if (this.quiet === PAUSE_FRAMES) return this.partial(true)
    if (this.sincePartial >= PARTIAL_FRAMES && !this.quiet) this.partial(false)
  }

  flush() { if (this.speaking) this.finish() }

  private partial(paused: boolean) {
    this.sincePartial = 0
    if (this.voiced >= MIN_VOICED && (!this.quick || paused)) this.events.onPartial(this.audio(), paused)
  }

  private finish() {
    // A cough or a click is a start with too little voice in it.
    const audio = this.voiced >= MIN_VOICED && this.isNear() ? this.audio() : null
    const heard = this.quiet >= PAUSE_FRAMES
    this.speaking = false
    this.frames = []
    this.loud = 0
    this.events.onEnd(audio, heard)
  }

  /** Whether this turn came from the microphone's owner, not someone across the room. */
  private isNear() {
    if (!this.nearOnly) return true
    const level = this.loudness.sort((a, b) => a - b)[Math.floor(this.loudness.length * 0.8)]
    if (level < this.owner * FAR && ++this.far < FAR_TURNS) return false
    this.owner = this.far >= FAR_TURNS || !this.owner ? level : this.owner * 0.7 + level * 0.3
    this.far = 0
    return true
  }

  private audio() {
    const out = new Float32Array(this.frames.length * this.frames[0].length)
    this.frames.forEach((frame, index) => out.set(frame, index * frame.length))
    return out
  }
}
