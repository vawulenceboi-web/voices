import { denied } from '@/lib/clip-api'
import { makeTokens } from '@/lib/call/token'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const INVITE_HOURS = 24

export async function POST(request: Request) {
  const refusal = denied(request)
  if (refusal) return refusal
  const secret = process.env.CALL_SECRET || ''
  if (secret.length < 32) return Response.json({ detail: 'Calls are not set up yet.' }, { status: 503 })
  return Response.json(makeTokens(secret, INVITE_HOURS))
}
