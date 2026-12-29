import { denied, runpod } from '@/lib/clip-api'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const MAX_TEXT = 3000
const MAX_VOICE = 3_000_000

export async function POST(request: Request) {
  const refusal = denied(request)
  if (refusal) return refusal

  const body = await request.json().catch(() => null)
  const text = typeof body?.text === 'string' ? body.text.trim() : ''
  const voice = typeof body?.voice === 'string' ? body.voice : ''
  if (!text) return Response.json({ detail: 'Enter some text first.' }, { status: 400 })
  if (text.length > MAX_TEXT) return Response.json({ detail: `Text is over ${MAX_TEXT} characters.` }, { status: 422 })
  if (!voice || voice.length > MAX_VOICE) return Response.json({ detail: 'Choose a voice first.' }, { status: 400 })

  const { data, error } = await runpod('run', {
    input: { text, voice },
    // Stops a stuck job from using up credit, and drops one nobody could start.
    policy: { executionTimeout: 300_000, ttl: 1_200_000 },
  })
  return error ?? Response.json({ id: data.id })
}
