import { SERVER } from '@/lib/call/service'
import { denied, runpod } from '@/lib/clip-api'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// RunPod stops the job here even if everything else fails.
const LONGEST_MS = 2 * 3600_000
const WAIT_MS = 20 * 60_000

/** Asks for one GPU for the whole call. It ends by itself soon after the page is gone. */
export async function POST(request: Request) {
  const refusal = denied(request)
  if (refusal) return refusal
  const token = (await request.json().catch(() => null))?.token
  if (typeof token !== 'string' || !/^[a-f0-9]{32}\.voice\.\d+\.[\w-]+$/.test(token)) return Response.json({ detail: 'This call has expired. Start a new one.' }, { status: 400 })
  const { data, error } = await runpod('run', {
    input: { call: { url: `${SERVER}/voice`, token, origin: request.headers.get('origin') || new URL(request.url).origin } },
    policy: { executionTimeout: LONGEST_MS, ttl: LONGEST_MS + WAIT_MS },
  }, true)
  return error ?? Response.json({ id: data.id })
}

/** Gives the GPU back, or stops looking for one. */
export async function DELETE(request: Request) {
  const refusal = denied(request)
  if (refusal) return refusal
  const id = new URL(request.url).searchParams.get('id') || ''
  if (!/^[A-Za-z0-9-]{1,80}$/.test(id)) return Response.json({ detail: 'Unknown call.' }, { status: 400 })
  const { error } = await runpod(`cancel/${id}`, {}, true)
  return error ?? Response.json({ ok: true })
}
