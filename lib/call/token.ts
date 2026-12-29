import { createHmac, randomBytes } from 'node:crypto'

/** Checked by call-server/worker.js. Whoever holds one can join that call as that side. */
export function makeTokens(secret: string, hours: number) {
  const room = randomBytes(16).toString('hex')
  const expiry = Math.floor(Date.now() / 1000) + hours * 3600
  const sign = (role: 'host' | 'guest') => {
    const body = `${room}.${role}.${expiry}`
    return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`
  }
  return { host: sign('host'), guest: sign('guest') }
}
