import { isPhone, sameDevice, sameNetwork } from './device'
import type { Times } from './outgoing'
import { SERVER } from './service'

// One side of a call. The host always makes the offer, so both sides never
// negotiate at once. Outgoing sound is the microphone, or
// nothing while the cloned voice is used, which travels as data instead. Incoming sound is only ever handed to the page.
export type CallState = 'preparing' | 'connecting' | 'waiting' | 'live' | 'reconnecting' | 'ended'

type Events = {
  onState: (state: CallState) => void
  onRemote: (stream: MediaStream) => void
  /** A piece of the cloned voice arrived, or null to stop playing. */
  onClip?: (samples: Int16Array | null, rate: number) => void
  /** The other side can now be heard, or not for a moment. */
  onReady?: (ready: boolean) => void
  onError: (message: string) => void
  /** How the page is playing the call, for the logs. */
  playing?: () => string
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
  [detail: string]: unknown
}

const LOST_AFTER_MS = 4000
const RETRY_MS = 8000
const SLOW_MS = 20_000
const SOUND_CHECK_MS = 6000
const CHUNK = 16_000
const QUEUED = 256_000
const SENDING_MS = 2000
const UNHEARD_TEXT = 'The other person is not getting your sound. End the call, reload this page and start again.'
const SAME_TEXT = 'Both sides of this call are on the same phone. A phone only runs one of them at a time, so open the link on a second phone or a computer.'
const NEAR_TEXT = 'Both devices are on the same Wi-Fi. If they are in the same room, you will hear an echo that repeats. Use headphones, or move one to another room.'
const SLOW_TEXT = 'Still trying to connect. Both people must keep the call open on screen, each on their own phone or computer.'

export class Call {
  private client = crypto.randomUUID()
  private socket?: WebSocket
  private peer?: RTCPeerConnection
  private channel?: RTCDataChannel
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
  private repairs = 0
  private stops = 0
  private timers = new Set<ReturnType<typeof setTimeout>>()
  private heartbeat?: ReturnType<typeof setInterval>
  // Signals are handled strictly in order; each one may await.
  private queue = Promise.resolve()

  constructor(private role: 'host' | 'guest', private token: string, private track: MediaStreamTrack | null, private events: Events, private ready = true) {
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

  /** Swaps what the other side hears without reconnecting. Null sends nothing. */
  async setOutgoing(track: MediaStreamTrack | null) {
    if (track === this.track) return
    this.track = track
    await this.peer?.getSenders()[0]?.replaceTrack(track)
  }

  /** Whether the other person may be in the same room. */
  get near() { return sameNetwork(this.peer?.localDescription?.sdp, this.peer?.remoteDescription?.sdp) }

  /** Sends a piece of the cloned voice. */
  async playThere(samples: Float32Array, rate: number) {
    const channel = this.channel
    if (channel?.readyState !== 'open') throw new Error('The candidate is not connected.')
    const data = Int16Array.from(samples, sample => Math.max(-1, Math.min(1, sample)) * 32767)
    const { stops } = this
    channel.send(JSON.stringify({ rate, bytes: data.byteLength }))
    for (let at = 0; at < data.byteLength; at += CHUNK) {
      while (channel.bufferedAmount > QUEUED) {
        await new Promise(resolve => setTimeout(resolve, 10))
        if (stops !== this.stops) return
        if (channel.readyState !== 'open') throw new Error('The candidate is not connected.')
      }
      channel.send(data.buffer.slice(at, at + CHUNK))
    }
  }

  stopThere() {
    this.stops++
    if (this.channel?.readyState === 'open') this.channel.send(JSON.stringify({ stop: true }))
  }

  /** Tells the candidate's page whether the cloned voice can be used. */
  setReady(ready: boolean) {
    this.ready = ready
    if (this.channel?.readyState === 'open') this.channel.send(JSON.stringify({ ready }))
  }

  private receive(channel: RTCDataChannel) {
    let rate = 0
    let data = new Uint8Array(0)
    let filled = 0
    channel.binaryType = 'arraybuffer'
    channel.onopen = () => { if (channel === this.channel && this.role === 'host') this.setReady(this.ready) }
    channel.onmessage = ({ data: part }) => {
      if (typeof part === 'string') {
        const message = JSON.parse(part)
        if (typeof message.ready === 'boolean') return this.events.onReady?.(message.ready)
        if (message.stop) { data = new Uint8Array(0); filled = 0; return this.events.onClip?.(null, 0) }
        // About three minutes of speech is far more than one piece.
        if (!(message.bytes > 0 && message.bytes < 10_000_000)) return
        rate = message.rate
        data = new Uint8Array(message.bytes)
        filled = 0
        return
      }
      const bytes = new Uint8Array(part as ArrayBuffer)
      // Left over from a piece that was stopped.
      if (filled + bytes.length > data.length) return
      data.set(bytes, filled)
      filled += bytes.length
      if (filled === data.length) this.events.onClip?.(new Int16Array(data.buffer), rate)
    }
  }

  logSound() { if (this.peer) void this.report(this.peer) }

  /** Where the time went for one sentence, in milliseconds. Never the words. */
  logTimes(times: Times) { this.send({ type: 'report', state: 'spoken', ...times }) }

  /** Notices when nothing leaves this device, which iPhones can do without any error, and repairs it. */
  private checkSending(peer: RTCPeerConnection, before = -1, still = 0) {
    this.later(async () => {
      if (peer !== this.peer) return
      let packets = 0
      ;(await peer.getStats().catch(() => new Map()) as RTCStatsReport).forEach(stat => { if (stat.type === 'outbound-rtp') packets = stat.packetsSent })
      if (peer !== this.peer) return
      const stuck = this.connected && this.track?.enabled && packets === before
      if (!stuck) {
        if (still > 1 && packets > before) this.events.onError('')
        return this.checkSending(peer, packets)
      }
      if (still === 0) {
        void this.report(peer)
        const sender = peer.getSenders()[0]
        await sender?.replaceTrack(null).then(() => sender.replaceTrack(this.track)).catch(() => undefined)
      } else if (still === 2 && this.repairs++ < 2) {
        // A fresh connection often restarts the sound.
        return this.recover()
      } else if (still === 3) this.events.onError(UNHEARD_TEXT)
      this.checkSending(peer, packets, still + 1)
    }, SENDING_MS)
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
        if (this.track) this.peer!.addTrack(this.track)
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
      if (!this.ended && this.here && !this.connected) this.events.onError(this.onOnePhone() ? SAME_TEXT : SLOW_TEXT)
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
    this.channel = peer.createDataChannel('voice', { negotiated: true, id: 0 })
    this.receive(this.channel)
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
        this.events.onError(this.place())
        this.later(() => {
          if (peer !== this.peer) return
          void this.report(peer)
          // The addresses may not all have been known at first.
          if (this.connected && this.place()) this.events.onError(this.place())
        }, SOUND_CHECK_MS)
        this.checkSending(peer)
        this.events.onState('live')
      } else if (peer.connectionState === 'disconnected' || peer.connectionState === 'failed') {
        this.events.onState(this.wasLive ? 'reconnecting' : 'connecting')
        void this.report(peer)
        this.later(() => { if (peer === this.peer && !this.connected) void this.recover() }, LOST_AFTER_MS)
      }
    }
  }

  /** A warning if the two devices are too close together to work well. */
  private place() {
    if (this.onOnePhone()) return SAME_TEXT
    return sameNetwork(this.peer?.localDescription?.sdp, this.peer?.remoteDescription?.sdp) ? NEAR_TEXT : ''
  }

  private onOnePhone() {
    // Descriptions gain the addresses as they are found.
    return isPhone() && sameDevice(this.peer?.localDescription?.sdp, this.peer?.remoteDescription?.sdp)
  }

  /** Lets the logs explain a silent or lost call. Never holds addresses or speech. */
  private async report(peer: RTCPeerConnection) {
    const kinds = (sdp?: string) => [...new Set([...(sdp || '').matchAll(/ typ (\w+)/g)].map(match => match[1]))].join('+') || 'none'
    const { connectionState: state, localDescription, remoteDescription } = peer
    let packets = 0
    let heard = 0
    let sent = 0
    let out = 0
    ;(await peer.getStats().catch(() => new Map()) as RTCStatsReport).forEach(stat => {
      if (stat.type === 'inbound-rtp') { packets = stat.packetsReceived; heard = stat.totalAudioEnergy }
      if (stat.type === 'outbound-rtp') out = stat.packetsSent
      if (stat.type === 'media-source') sent = stat.totalAudioEnergy
    })
    this.send({
      type: 'report', state, mine: kinds(localDescription?.sdp), theirs: kinds(remoteDescription?.sdp),
      same: sameDevice(localDescription?.sdp, remoteDescription?.sdp), hidden: document.hidden,
      packets, out, near: sameNetwork(localDescription?.sdp, remoteDescription?.sdp), track: this.track ? `${this.track.readyState}${this.track.muted ? ' muted' : ''}${this.track.enabled ? '' : ' off'}` : 'clone', heard: Number(heard || 0).toFixed(5), sent: Number(sent || 0).toFixed(5), playing: this.events.playing?.(),
    })
  }

  private recover() {
    // Asking through hello finds out whether the other side is still there.
    if (this.role === 'host') this.queue = this.queue.then(() => this.offer()).catch(() => undefined)
    else this.hello()
  }

  private async offer() {
    this.create(crypto.randomUUID())
    const id = this.peerId
    this.peer!.addTransceiver(this.track ?? 'audio', { direction: 'sendrecv' })
    await this.peer!.setLocalDescription()
    this.send({ type: 'offer', id, sdp: this.peer!.localDescription!.sdp })
    // The offer may be lost while the other side is offline.
    this.later(() => { if (this.peerId === id && !this.connected && (this.here || this.wasLive)) void this.recover() }, LOST_AFTER_MS * 3)
  }
}

export async function openMicrophone() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      // Voice isolation is newer and stronger; browsers without it ignore it.
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, voiceIsolation: true } as MediaTrackConstraints,
    })
    return stream.getAudioTracks()[0]
  } catch {
    throw new Error('The microphone is blocked. Allow it for this site in your browser settings, then try again.')
  }
}
