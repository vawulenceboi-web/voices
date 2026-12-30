// Calls from the recruiter's page to the call server. The host token proves who asks.
/** Address of call-server/. Not a secret: it only answers our own site. */
export const SERVER = process.env.NEXT_PUBLIC_CALL_SERVER || 'wss://voices-calls.ekobake14576.workers.dev'
const HTTP = SERVER.replace(/^ws/, 'http')

export const startCall = (passcode: string) => fetch(`${HTTP}/start`, { method: 'POST', headers: { 'x-passcode': passcode } })

export type Turn = { who: 'candidate' | 'recruiter'; text: string }
export type Brief = { job: string; resume: string }

function wav16(samples: Float32Array) {
  const view = new DataView(new ArrayBuffer(44 + samples.length * 2))
  const text = (at: number, value: string) => [...value].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)))
  text(0, 'RIFF'); view.setUint32(4, 36 + samples.length * 2, true); text(8, 'WAVEfmt ')
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true)
  view.setUint32(24, 16000, true); view.setUint32(28, 32000, true)
  view.setUint16(32, 2, true); view.setUint16(34, 16, true)
  text(36, 'data'); view.setUint32(40, samples.length * 2, true)
  samples.forEach((s, i) => view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, s)) * 32767, true))
  return view.buffer as ArrayBuffer
}

async function post(path: string, token: string, body: BodyInit, signal?: AbortSignal) {
  const response = await fetch(HTTP + path, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body, signal })
  if (!response.ok) throw new Error((await response.json().catch(() => undefined))?.detail || 'The call service did not answer.')
  return response
}

export async function transcribe(token: string, audio: Float32Array, signal?: AbortSignal): Promise<string> {
  return (await (await post('/transcribe', token, wav16(audio), signal)).json()).text
}

/** With a model that stays silent when nobody spoke, and says how sure it is. */
export async function transcribeSurely(token: string, audio: Float32Array): Promise<{ text: string; confidence: number }> {
  return (await post('/transcribe?exact', token, wav16(audio), AbortSignal.timeout(8000))).json()
}

/** Hands over the suggestions each time they grow, so they appear as they are written. */
export async function suggest(token: string, brief: Brief, turns: Turn[], onText: (lines: string[]) => void, signal: AbortSignal) {
  const response = await post('/suggest', token, JSON.stringify({ brief, turns }), signal)
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  let text = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += value
    const events = buffer.split('\n')
    buffer = events.pop()!
    for (const event of events) {
      if (!event.startsWith('data: {')) continue
      const data = JSON.parse(event.slice(6))
      text += data.choices?.[0]?.delta?.content ?? data.response ?? ''
    }
    const lines = text.split('\n').map(line => line.replace(/^\s*(?:[-*•]|\d[.)])\s*/, '').replace(/^["“]|["”]\s*$/g, '').trim()).filter(Boolean)
    if (lines.length) onText(lines.slice(0, 3))
  }
}
