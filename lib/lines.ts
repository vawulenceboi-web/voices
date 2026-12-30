import { clearState, loadState, saveState } from './phone-store'

/** A sentence in a cloned voice, made before a call so it plays at once without a GPU. */
export type PreparedLine = { id: string; text: string; audio?: Float32Array; /** RunPod job still making it. */ job?: string }
export type ReadyLine = PreparedLine & { audio: Float32Array }
export const MAX_LINE = 200
export const MAX_LINES = 30
// Nothing here may promise anything about a job.
export const STARTERS = [
  'Hi, thanks for joining. How are you today?',
  'Could you tell me a little about your experience?',
  'What made you interested in this role?',
  "That's a good question. Let me check and get back to you.",
  'Sorry, could you say that again, please?',
  'Do you have any questions for me?',
  "Thank you for your time today. We'll be in touch about the next steps.",
]

const key = (voiceId: string) => `lines-${voiceId}`
export const learnedKey = (voiceId: string) => `learned-${voiceId}`
export const loadLines = async (voiceId: string) => await loadState<PreparedLine[]>(key(voiceId)) || []
export const isReady = (line: PreparedLine): line is ReadyLine => Boolean(line.audio)

let turn: Promise<unknown> = Promise.resolve()
/** One change at a time, so a finished line cannot undo a deletion. */
export function changeLines(voiceId: string, change: (lines: PreparedLine[]) => PreparedLine[]) {
  const work = turn.then(async () => {
    const next = change(await loadLines(voiceId))
    await saveState(key(voiceId), next)
    return next
  })
  turn = work.catch(() => undefined)
  return work
}

/** Everything made from a voice goes when the voice does. */
export async function forgetLines(voiceId: string) {
  await clearState(key(voiceId))
  await clearState(learnedKey(voiceId))
}
