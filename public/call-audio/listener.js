// Turns one audio track into 20 ms frames at 16 kHz, each with the untouched sound
// it came from, which the voice finder needs.
const RATE = 16000
const FRAME = 320

class Listener extends AudioWorkletProcessor {
  constructor() {
    super()
    this.step = sampleRate / RATE
    this.sum = 0
    this.count = 0
    this.next = this.step
    this.position = 0
    this.frame = new Float32Array(FRAME)
    this.filled = 0
    this.full = []
  }

  process([input]) {
    const channel = input[0]
    if (!channel) return true
    for (const sample of channel) {
      // Averaging whole windows keeps high notes from folding into speech.
      this.sum += sample
      this.full.push(sample)
      this.count++
      if (++this.position < this.next) continue
      this.next += this.step
      this.frame[this.filled++] = this.sum / this.count
      this.sum = this.count = 0
      if (this.filled === FRAME) {
        const full = Float32Array.from(this.full)
        this.port.postMessage({ frame: this.frame, full }, [this.frame.buffer, full.buffer])
        this.full = []
        this.frame = new Float32Array(FRAME)
        this.filled = 0
      }
    }
    return true
  }
}

registerProcessor('listener', Listener)
