// Introduces the two sides of a call to each other. It passes connection details
// only: the sound travels between the browsers, encrypted, and never comes here.
import { DurableObject } from 'cloudflare:workers'

const ROLES = ['host', 'guest']
const RELAYED = ['hello', 'offer', 'answer', 'candidate', 'bye']
const MAX_MESSAGE = 64 * 1024

const bytes = text => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))

/** Tokens are made by lib/call/token.ts: "<room>.<role>.<expiry>.<signature>". */
async function readToken(token, secret) {
  try {
    const [room, role, expiry, signature, extra] = token.split('.')
    if (extra !== undefined || !ROLES.includes(role) || !(Number(expiry) * 1000 > Date.now())) return
    const encoder = new TextEncoder()
    const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify'])
    const valid = await crypto.subtle.verify('HMAC', key, bytes(signature), encoder.encode(`${room}.${role}.${expiry}`))
    return valid ? { room, role } : undefined
  } catch {
    return undefined
  }
}

async function iceServers(env) {
  const servers = [{ urls: 'stun:stun.cloudflare.com:3478' }]
  if (!env.TURN_KEY_ID || !env.TURN_KEY_TOKEN) return servers
  // A relay, for networks that block direct connections.
  const response = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.TURN_KEY_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ttl: 14400 }),
  }).catch(() => undefined)
  return response?.ok ? (await response.json()).iceServers : servers
}

export default {
  async fetch(request, env) {
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('ok')
    if (!env.CALL_SECRET || !env.ALLOWED_ORIGINS) return new Response('Not set up', { status: 503 })
    if (!env.ALLOWED_ORIGINS.split(',').includes(request.headers.get('Origin'))) return new Response('Forbidden', { status: 403 })
    // Sent as a subprotocol so that it stays out of URLs and logs.
    const [protocol, token = ''] = (request.headers.get('Sec-WebSocket-Protocol') || '').split(',').map(part => part.trim())
    const access = protocol === 'call' && await readToken(token, env.CALL_SECRET)
    if (!access) return new Response('Forbidden', { status: 403 })
    const headers = new Headers(request.headers)
    headers.set('x-role', access.role)
    return env.ROOMS.get(env.ROOMS.idFromName(access.room)).fetch(new Request(request, { headers }))
  },
}

export class Room extends DurableObject {
  async fetch(request) {
    const role = request.headers.get('x-role')
    // Reopening the page takes over from the old one.
    for (const old of this.ctx.getWebSockets(role)) old.close(4001, 'Opened somewhere else')
    const ice = await iceServers(this.env)
    const [client, server] = Object.values(new WebSocketPair())
    this.ctx.acceptWebSocket(server, [role])
    server.send(JSON.stringify({ type: 'welcome', ice, peer: this.others(role).length > 0 }))
    this.tell(role, { type: 'peer', here: true })
    return new Response(null, { status: 101, webSocket: client, headers: { 'Sec-WebSocket-Protocol': 'call' } })
  }

  others(role) {
    return this.ctx.getWebSockets(ROLES.find(other => other !== role)).filter(socket => socket.readyState === WebSocket.OPEN)
  }

  tell(role, message) {
    for (const socket of this.others(role)) socket.send(typeof message === 'string' ? message : JSON.stringify(message))
  }

  webSocketMessage(socket, message) {
    if (typeof message !== 'string' || message.length > MAX_MESSAGE) return
    if (message === 'ping') return socket.send('pong')
    let type
    try { type = JSON.parse(message).type } catch { return }
    if (RELAYED.includes(type)) this.tell(this.ctx.getTags(socket)[0], message)
  }

  webSocketClose(socket, code) {
    const [role] = this.ctx.getTags(socket)
    if (code !== 4001) this.tell(role, { type: 'peer', here: false })
  }
}
