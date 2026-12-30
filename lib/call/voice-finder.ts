type Module = {
  ready: Promise<unknown>
  HEAPF32: Float32Array
  _malloc: (bytes: number) => number
  _free: (at: number) => void
  _rnnoise_create: () => number
  _rnnoise_destroy: (state: number) => void
  _rnnoise_process_frame: (state: number, out: number, input: number) => number
}
// RNNoise works on 10 ms at 48 kHz.
const FRAME = 480
let loading: Promise<Module> | undefined

/** Tells a voice from fans, hiss and silence. Loudness alone cannot. */
export class VoiceFinder {
  private state: number
  private at: number
  private constructor(private module: Module) {
    this.state = module._rnnoise_create()
    this.at = module._malloc(FRAME * 4)
  }

  static async load() {
    loading ??= (async () => {
      const path = '/call-audio/rnnoise.js'
      const { default: create } = await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ path)
      const module = create({ locateFile: (name: string) => `/call-audio/${name}` }) as Module
      await module.ready
      return module
    })()
    loading.catch(() => { loading = undefined })
    return new VoiceFinder(await loading)
  }

  /** How likely 20 ms of sound, at any rate, holds a voice: 0 to 1. */
  chance(sound: Float32Array) {
    const { module, at } = this
    let best = 0
    for (let part = 0; part < 2; part++) {
      for (let i = 0; i < FRAME; i++) {
        const from = (part * FRAME + i) * sound.length / (FRAME * 2)
        const low = Math.floor(from)
        const next = sound[Math.min(low + 1, sound.length - 1)]
        module.HEAPF32[(at >> 2) + i] = (sound[low] + (next - sound[low]) * (from - low)) * 32768
      }
      best = Math.max(best, module._rnnoise_process_frame(this.state, at, at))
    }
    return best
  }

  close() {
    this.module._rnnoise_destroy(this.state)
    this.module._free(this.at)
  }
}
