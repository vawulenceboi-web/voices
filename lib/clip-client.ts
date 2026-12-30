import { SAMPLE_RATE, toWav } from './phone-voice'

// What My Voice and Calls share. One passcode and one list of voices serve both.
export type SavedVoice = { id: string; name: string; audio: Float32Array }
export const PASSCODE_KEY = 'clips-passcode'
export const VOICES = 'clip-voices'
export const previewKey = (id: string) => `preview-${id}`
/** A preview still being made, so leaving the page does not pay for it twice. */
export const previewJobKey = (id: string) => `preview-job-${id}`
export const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

export const toBase64 = (blob: Blob) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader()
  reader.onload = () => resolve(String(reader.result).split(',')[1])
  reader.onerror = () => reject(reader.error)
  reader.readAsDataURL(blob)
})

/** WAV opens in every app the clip might be shared to. */
export async function decodeClip(base64: string) {
  const bytes = Uint8Array.from(atob(base64), character => character.charCodeAt(0))
  const audio = await new OfflineAudioContext(1, 1, SAMPLE_RATE).decodeAudioData(bytes.buffer)
  return toWav(audio.getChannelData(0))
}

export class RequestError extends Error {
  constructor(public status: number, message: string) { super(message) }
}

export async function call(path: string, passcode: string, body?: unknown) {
  const response = await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: { 'x-passcode': passcode, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store',
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new RequestError(response.status, data.detail || 'Something went wrong. Try again.')
  return data
}
