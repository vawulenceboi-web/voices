import { createHash, timingSafeEqual } from 'node:crypto'

// Server side of the Home Screen app: starts and checks jobs on the RunPod
// Serverless endpoint. The RunPod key never reaches the browser.
const API = process.env.RUNPOD_API_URL || 'https://api.runpod.ai/v2'
// Not a secret: it does nothing without the key.
const ENDPOINT = 'nx0c92rlxvlh4e'
// Calls get their own endpoint so its GPU can stay on between replies. Until it
// exists they share the clips one.
const LIVE_ENDPOINT = process.env.RUNPOD_LIVE_ENDPOINT_ID?.trim() || ENDPOINT
const MIN_PASSCODE = 8

const fail = (status: number, detail: string) => Response.json({ detail }, { status })
const digest = (value: string) => createHash('sha256').update(value).digest()

/** Every job costs credit, so nothing runs without the passcode. */
export function denied(request: Request) {
  const passcode = (process.env.APP_PASSCODE || '').trim()
  if (!process.env.RUNPOD_API_KEY?.trim() || passcode.length < MIN_PASSCODE) {
    return fail(503, 'The app is not set up yet.')
  }
  if (!timingSafeEqual(digest(request.headers.get('x-passcode') || ''), digest(passcode))) {
    return fail(401, 'Wrong passcode.')
  }
}

export async function runpod(path: string, body?: unknown, live = false) {
  let response: Response
  try {
    response = await fetch(`${API}/${live ? LIVE_ENDPOINT : ENDPOINT}/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${process.env.RUNPOD_API_KEY?.trim()}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store',
      signal: AbortSignal.timeout(30_000),
    })
  } catch {
    return { error: fail(502, 'RunPod did not answer. Try again.') }
  }
  if (response.status === 404) {
    return { error: body ? fail(500, 'RunPod cannot find the voice engine with this key.') : fail(404, 'That clip has expired. Make it again.') }
  }
  // Not passed on as 401, which would make the app ask for the passcode again.
  if (response.status === 401 || response.status === 403) {
    return { error: fail(500, 'RunPod did not accept the key. Check RUNPOD_API_KEY in Vercel.') }
  }
  if (response.status === 402) return { error: fail(402, 'Your RunPod credit has run out.') }
  if (!response.ok) return { error: fail(502, `RunPod refused the request (${response.status}).`) }
  return { data: await response.json() }
}
