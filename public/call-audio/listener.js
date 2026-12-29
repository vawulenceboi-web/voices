// Turns one audio track into 20 ms frames at 16 kHz.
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
  }

  process([input]) {
    const channel = input[0]
    if (!channel) return true
    for (const sample of channel) {
      // Averaging whole windows keeps high notes from folding into speech.
      this.sum += sample
      this.count++
      if (++this.position < this.next) continue
      this.next += this.step
      this.frame[this.filled++] = this.sum / this.count
      this.sum = this.count = 0
      if (this.filled === FRAME) {
        this.port.postMessage(this.frame, [this.frame.buffer])
        this.frame = new Float32Array(FRAME)
        this.filled = 0
      }
    }
    return true
  }
}

registerProcessor('listener', Listener)
