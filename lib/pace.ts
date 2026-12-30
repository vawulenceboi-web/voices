// Slows speech down or speeds it up without changing how deep the voice is.
export const PACES = [
  { value: 0.8, name: 'Slowest' },
  { value: 0.9, name: 'Slower' },
  { value: 1, name: 'Normal' },
  { value: 1.1, name: 'Faster' },
]
const PACE_KEY = 'voice-pace'

export function loadPace() {
  const saved = Number(localStorage.getItem(PACE_KEY))
  return PACES.some(pace => pace.value === saved) ? saved : 1
}
export const savePace = (pace: number) => localStorage.setItem(PACE_KEY, String(pace))

/** Repeats or skips slivers of sound, each lined up with the one before it (WSOLA). */
export function changePace(input: Float32Array, rate: number, pace: number): Float32Array {
  const hop = Math.round(rate * 0.02)
  const size = hop * 2
  const reach = Math.round(rate * 0.01)
  if (pace === 1 || input.length < size * 2) return input
  const output = new Float32Array(Math.ceil(input.length / pace) + size)
  const fade = Float32Array.from({ length: size }, (_, i) => 0.5 - 0.5 * Math.cos((Math.PI * i) / hop))
  const last = input.length - size
  let from = 0
  let end = 0
  for (let at = 0; ; at += hop) {
    const ideal = Math.round(at * pace)
    if (ideal > last) break
    if (at > 0) {
      // What would have come next had nothing been changed.
      const next = Math.min(from + hop, last)
      let best = -Infinity
      let chosen = ideal
      for (let start = Math.max(0, ideal - reach); start <= Math.min(last, ideal + reach); start++) {
        let match = 0
        let energy = 1e-9
        for (let i = 0; i < size; i += 4) {
          match += input[start + i] * input[next + i]
          energy += input[start + i] ** 2
        }
        const score = match / Math.sqrt(energy)
        if (score > best) { best = score; chosen = start }
      }
      from = chosen
    }
    for (let i = 0; i < size; i++) output[at + i] += input[from + i] * (at === 0 && i < hop ? 1 : fade[i])
    end = at + size
  }
  return output.slice(0, end)
}
