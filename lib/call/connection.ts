import { SERVER } from './service'

// One side of a call. The host always makes the offer, so both sides never
// negotiate at once. Outgoing sound is a replaceable track: the microphone now,
// the cloned voice later. Incoming sound is only ever handed to the page.
export type CallState = 'connecting' | 'waiting' | 'live' | 'reconnecting' | 'ended'

type Events = {
  onState: (state: CallState) => void
  onRemote: (stream: MediaStream) => void
  onError: (message: string) => void
}
type Signal = {
  type: string
  id?: string
  client?: string
  here?: boolean
  peer?: boolean
  ice?: RTCIceServer[]
  sdp?: string
  candidate?: RTCIceCandidateInit
  state?: string
  mine?: string
  theirs?: string
}

const LOST_AFTER_MS = 4000
const RETRY_MS = 8000
const SLOW_MS = 20_000
const SLOW_TEXT = 'Still trying to connect. Both people must keep the call open on screen, each on their own phone or computer.'

export class Call {
  private client = crypto.randomUUID()
  private socket?: WebSocket
  private peer?: RTCPeerConnection
  private peerId = ''
  private otherClient = ''
  private ice: RTCIceServer[] = []
  private early: { id: string; candidate: RTCIceCandidateInit }[] = []
  private retries = 0
  private ended = false
  private wasLive = false
  /** Whether the server says the other side has the call open. */
  private here = false
  private greeting = 0
  private timers = new Set<ReturnType<typeof setTimeout>>()
  private heartbeat?: ReturnType<typeof setInterval>
  // Signals are handled strictly in order; each one may await.
  private queue = Promise.resolve()

  constructor(private role: 'host' | 'guest', private token: string, private track: MediaStreamTrack, private events: Events) {
    this.events.onState('connecting')
    this.open()
    document.addEventListener('visibilitychange', this.wake)
    window.addEventListener('online', this.wake)
  }

  /** Phones pause pages that are off screen, which can leave a dead link that still looks open. */
  private wake = () => {
    if (this.ended || document.hidden || this.connected) return
    this.retries = 0
    const old = this.socket
    this.open()
    old?.close()
  }

  /** Swaps what the other side hears without reconnecting. */
  async setOutgoing(track: MediaStreamTrack) {
    this.track = track
    await this.peer?.getSenders()[0]?.replaceTrack(track)
  }

  stats() { return this.peer?.getStats() }

  end() {
    this.send({ type: 'bye' })
    this.finish()
  }

  private finish() {
    if (this.ended) return
    this.ended = true
    this.timers.forEach(clearTimeout)
    clearInterval(this.heartbeat)
    document.removeEventListener('visibilitychange', this.wake)
    window.removeEventListener('online', this.wake)
    this.peer?.close()
    this.socket?.close(1000)
    this.events.onState('ended')
  }

  private later(action: () => void, ms: number) {
    const timer = setTimeout(() => { this.timers.delete(timer); if (!this.ended) action() }, ms)
    this.timers.add(timer)
  }

  private send(signal: Signal) {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(signal))
  }

  private open() {
    const socket = new WebSocket(SERVER, ['call', this.token])
    this.socket = socket
    let welcomed = false
    socket.onmessage = ({ data }) => {
      if (data === 'pong') return
      welcomed = true
      this.queue = this.queue.then(() => this.ended ? undefined : this.handle(JSON.parse(data))).catch(error => this.events.onError(String(error?.message || error)))
    }
    socket.onclose = ({ code }) => {
      if (this.ended || socket !== this.socket) return
      if (code === 4001) {
        this.events.onError('This call was opened somewhere else.')
        return this.finish()
      }
      if (!welcomed && ++this.retries > 6) {
        this.events.onError('Could not reach the call. The link may have expired.')
        return this.finish()
      }
      // Sound keeps flowing without the socket, so reconnect quietly.
      this.later(() => this.open(), Math.min(500 * 2 ** this.retries, 8000))
    }
    clearInterval(this.heartbeat)
    this.heartbeat = setInterval(() => { if (socket.readyState === WebSocket.OPEN) socket.send('ping') }, 25_000)
  }

  private async handle(signal: Signal) {
    switch (signal.type) {
      case 'welcome':
        this.retries = 0
        this.ice = signal.ice || []
        this.here = Boolean(signal.peer)
        if (this.here) this.hello()
        else if (!this.connected) this.events.onState('waiting')
        break
      case 'peer':
        this.here = Boolean(signal.here)
        if (this.here) this.hello()
        else if (!this.connected) this.events.onState(this.wasLive ? 'reconnecting' : 'waiting')
        break
      case 'hello': {
        const returning = signal.client === this.otherClient
        this.otherClient = signal.client || ''
        if (this.role === 'host' && !(returning && this.connected)) await this.offer()
        break
      }
      case 'offer':
        if (this.role !== 'guest') break
        this.create(signal.id!)
        await this.peer!.setRemoteDescription({ type: 'offer', sdp: signal.sdp })
        this.peer!.addTrack(this.track)
        await this.flush()
        await this.peer!.setLocalDescription()
        this.send({ type: 'answer', id: this.peerId, sdp: this.peer!.localDescription!.sdp })
        break
      case 'answer':
        if (this.role !== 'host' || signal.id !== this.peerId) break
        await this.peer!.setRemoteDescription({ type: 'answer', sdp: signal.sdp })
        await this.flush()
        break
      case 'candidate':
        if (!signal.candidate) break
        this.early.push({ id: signal.id!, candidate: signal.candidate })
        if (this.peer?.remoteDescription) await this.flush()
        break
      case 'bye':
        this.finish()
    }
  }

  private get connected() { return this.peer?.connectionState === 'connected' }

  private hello() {
    this.send({ type: 'hello', client: this.client })
    if (!this.connected && !this.wasLive) this.events.onState('connecting')
    // The other page may be paused, so the guest keeps asking until an offer comes.
    const greeting = ++this.greeting
    const before = this.peerId
    if (this.role === 'guest') this.later(() => { if (greeting === this.greeting && before === this.peerId && this.here && !this.connected) this.hello() }, RETRY_MS)
    this.watch()
  }

  private slow?: ReturnType<typeof setTimeout>
  private watch() {
    if (this.slow || this.connected) return
    this.slow = setTimeout(() => {
      this.slow = undefined
      if (!this.ended && this.here && !this.connected) this.events.onError(SLOW_TEXT)
    }, SLOW_MS)
    this.timers.add(this.slow)
  }

  private async flush() {
    const ready = this.early.filter(item => item.id === this.peerId)
    this.early = this.early.filter(item => item.id !== this.peerId).slice(-50)
    for (const { candidate } of ready) await this.peer!.addIceCandidate(candidate)
  }

  private create(id: string) {
    this.peer?.close()
    const peer = new RTCPeerConnection({ iceServers: this.ice })
    this.peer = peer
    this.peerId = id
    this.events.onState(this.wasLive ? 'reconnecting' : 'connecting')
    peer.onicecandidate = ({ candidate }) => { if (candidate) this.send({ type: 'candidate', id, candidate: candidate.toJSON() }) }
    peer.ontrack = ({ track }) => this.events.onRemote(new MediaStream([track]))
    peer.onconnectionstatechange = () => {
      if (peer !== this.peer || this.ended) return
      if (peer.connectionState === 'connected') {
        this.wasLive = true
        clearTimeout(this.slow)
        this.slow = undefined
        this.events.onError('')
        this.events.onState('live')
      } else if (peer.connectionState === 'disconnected' || peer.connectionState === 'failed') {
        this.events.onState(this.wasLive ? 'reconnecting' : 'connecting')
        this.report(peer)
        this.later(() => { if (peer === this.peer && !this.connected) void this.recover() }, LOST_AFTER_MS)
      }
    }
  }

  /** Says what kind of route failed, never the addresses, so logs can explain it. */
  private report(peer: RTCPeerConnection) {
    const kinds = (sdp?: string) => [...new Set([...(sdp || '').matchAll(/ typ (\w+)/g)].map(match => match[1]))].join('+') || 'none'
    this.send({ type: 'report', state: peer.connectionState, mine: kinds(peer.localDescription?.sdp), theirs: kinds(peer.remoteDescription?.sdp) })
  }

  private recover() {
    // Asking through hello finds out whether the other side is still there.
    if (this.role === 'host') this.queue = this.queue.then(() => this.offer()).catch(() => undefined)
    else this.hello()
  }

  private async offer() {
    this.create(crypto.randomUUID())
    const id = this.peerId
    this.peer!.addTrack(this.track)
    await this.peer!.setLocalDescription()
    this.send({ type: 'offer', id, sdp: this.peer!.localDescription!.sdp })
    // The offer may be lost while the other side is offline.
    this.later(() => { if (this.peerId === id && !this.connected && (this.here || this.wasLive)) void this.recover() }, LOST_AFTER_MS * 3)
  }
}

export async function openMicrophone() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    })
    return stream.getAudioTracks()[0]
  } catch {
    throw new Error('The microphone is blocked. Allow it for this site in your browser settings, then try again.')
  }
}
