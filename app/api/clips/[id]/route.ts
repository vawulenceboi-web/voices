import { denied, runpod } from '@/lib/clip-api'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const refusal = denied(request)
  if (refusal) return refusal
  const { id } = await context.params
  if (!/^[A-Za-z0-9-]{1,80}$/.test(id)) return Response.json({ detail: 'Unknown clip.' }, { status: 400 })

  const { data, error } = await runpod(`status/${id}`, undefined, new URL(request.url).searchParams.has('live'))
  if (error) return error
  if (data.status === 'COMPLETED' && data.output?.audio) {
    return Response.json({ state: 'done', audio: data.output.audio })
  }
  if (data.status === 'IN_QUEUE') return Response.json({ state: 'starting' })
  if (data.status === 'IN_PROGRESS') return Response.json({ state: 'speaking' })
  const reason = data.output?.error ?? data.error
  // Worker checks reply in one plain sentence; anything longer is a crash trace.
  const plain = typeof reason === 'string' && reason.length < 120 && !reason.includes('{') ? reason : 'The clip could not be made. Try again.'
  return Response.json({ state: 'failed', detail: data.status === 'TIMED_OUT' ? 'That took too long, so it was stopped. Try shorter text.' : plain })
}

/** Takes a clip out of the queue, so a GPU is not paid for later. */
export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }) {
  const refusal = denied(request)
  if (refusal) return refusal
  const { id } = await context.params
  if (!/^[A-Za-z0-9-]{1,80}$/.test(id)) return Response.json({ detail: 'Unknown clip.' }, { status: 400 })
  const { error } = await runpod(`cancel/${id}`, {})
  return error ?? Response.json({ state: 'cancelled' })
}
