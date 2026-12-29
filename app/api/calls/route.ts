import { denied } from '@/lib/clip-api'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/** Asked by the call server, which only opens a call for someone with the passcode. */
export function POST(request: Request) {
  return denied(request) ?? Response.json({ ok: true })
}
