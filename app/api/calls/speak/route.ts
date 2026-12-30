import { denied, runpod } from '@/lib/clip-api'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 60

const MAX_TEXT = 400
// A reply nobody waits for any more must not start a GPU.
const LATE_MS = 20_000
const MAX_VOICE = 3_000_000

/** One short piece of a reply. Answers with the sound, or an id to ask about later. */
export async function POST(request: Request) {
  const refusal = denied(request)
  if (refusal) return refusal
  const body = await request.json().catch(() => null)
  const text = typeof body?.text === 'string' ? body.text.trim() : ''
  const voice = typeof body?.voice === 'string' ? body.voice : ''
  if (!text || text.length > MAX_TEXT) return Response.json({ detail: 'Enter a shorter reply.' }, { status: 400 })
  if (!voice || voice.length > MAX_VOICE) return Response.json({ detail: 'Choose a voice first.' }, { status: 400 })
  const { data, error } = await runpod('runsync?wait=20000', { input: { text, voice }, policy: { executionTimeout: 60_000, ttl: body.waking ? 300_000 : LATE_MS } }, true)
  if (error) return error
  if (data.status === 'COMPLETED' && data.output?.audio) return Response.json({ state: 'done', audio: data.output.audio })
  if (data.status === 'IN_QUEUE' || data.status === 'IN_PROGRESS') return Response.json({ state: 'starting', id: data.id })
  return Response.json({ detail: 'The cloned voice failed.' }, { status: 502 })
}

/** Drops work that was interrupted before it was spoken. */
export async function DELETE(request: Request) {
  const refusal = denied(request)
  if (refusal) return refusal
  const id = new URL(request.url).searchParams.get('id') || ''
  if (!/^[A-Za-z0-9-]{1,80}$/.test(id)) return Response.json({ detail: 'Unknown clip.' }, { status: 400 })
  const { error } = await runpod(`cancel/${id}`, {}, true)
  return error ?? Response.json({ ok: true })
}
