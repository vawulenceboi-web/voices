import { SERVER } from './service'

const CHUNK = 256 * 1024
const RECONNECT_MS = 1000
const CHECK_MS = 3000
const PING_MS = 20_000
// A short network drop is not a lost GPU.
const GONE_MS = 4000

type Waiting = { done: (sound: ArrayBuffer) => void; fail: (error: Error) => void }

/**
 * The GPU that speaks in the cloned voice. It is held by one job for the whole
 * call, because RunPod may switch it off between jobs.
 */
export class Engine {
  private socket?: WebSocket
  private job?: string
  private asking = false
  private closed = false
  private here = false
  private waiting = new Map<string, Waiting>()
  private incoming?: { id: string; size: number; parts: ArrayBuffer[]; got: number }
  private timers: ReturnType<typeof setInterval>[] = []
  private leaving?: ReturnType<typeof setTimeout>
  private wanted = false
  ready = false

  constructor(
    private tokens: { host: string; voice: string },
    private voice: Uint8Array<ArrayBuffer>,
    private passcode: string,
    private events: { onReady: (ready: boolean) => void; onError: (error: Error) => void },
  ) {
    this.connect()
    this.timers.push(setInterval(() => void this.check(), CHECK_MS), setInterval(() => this.send('ping'), PING_MS))
    addEventListener('pagehide', this.hide)
  }

  /** A page that may come back keeps its GPU for a minute. */
  private hide = (event: PageTransitionEvent) => { if (!event.persisted) this.close() }

  private get headers() { return { 'x-passcode': this.passcode, 'Content-Type': 'application/json' } }

  private connect() {
    if (this.closed) return
    const socket = this.socket = new WebSocket(`${SERVER}/voice`, ['call', this.tokens.host])
    socket.binaryType = 'arraybuffer'
    socket.onmessage = ({ data }) => { if (socket === this.socket) this.receive(data) }
    socket.onclose = () => {
      if (socket !== this.socket) return
      this.incoming = undefined
      this.left()
      setTimeout(() => this.connect(), RECONNECT_MS)
    }
  }

  private send(message: string | ArrayBuffer) { if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(message) }

  private receive(data: string | ArrayBuffer) {
    if (typeof data !== 'string') {
      const clip = this.incoming
      if (!clip) return
      clip.parts.push(data)
      clip.got += data.byteLength
      if (clip.got < clip.size) return
      this.incoming = undefined
      void new Blob(clip.parts).arrayBuffer().then(sound => this.waiting.get(clip.id)?.done(sound))
      return
    }
    if (data === 'pong') return
    const message = JSON.parse(data)
    if (message.type === 'peer' || message.type === 'welcome') {
      if (message.type === 'peer' ? message.here : message.peer) { clearTimeout(this.leaving); this.leaving = undefined; this.here = true } else this.left()
    } else if (message.type === 'need') {
      this.send(JSON.stringify({ type: 'voice', size: this.voice.byteLength }))
      for (let at = 0; at < this.voice.byteLength; at += CHUNK) this.send(this.voice.slice(at, at + CHUNK).buffer)
    } else if (message.type === 'ready') {
      this.set(true)
    } else if (message.type === 'sound') {
      this.incoming = { id: message.id, size: message.size, parts: [], got: 0 }
    } else if (message.type === 'failed') {
      const error = new Error('The cloned voice failed.')
      if (message.id) this.waiting.get(message.id)?.fail(error)
      else this.events.onError(new Error('The voice recording could not be read. Choose another voice.'))
    }
  }

  private left() {
    this.leaving ??= setTimeout(() => {
      this.leaving = undefined
      this.here = false
      this.set(false)
    }, GONE_MS)
  }

  private set(ready: boolean) {
    if (this.ready === ready || this.closed) return
    this.ready = ready
    if (!ready) this.waiting.forEach(({ fail }) => fail(new Error('The GPU stopped, so the candidate did not hear that.')))
    this.events.onReady(ready)
  }

  /** Looks for a GPU until there is one. */
  wake() {
    this.wanted = true
    void this.check()
  }

  /** Stops looking, after a long silence. */
  rest() { this.wanted = false }

  /** Tells the GPU that the call is still going on. */
  stay() { this.send(JSON.stringify({ type: 'here' })) }

  private async check() {
    if (this.closed || this.asking || this.here || !this.wanted) return
    this.asking = true
    try {
      if (this.job) {
        const response = await fetch(`/api/clips/${this.job}?live=1`, { headers: this.headers })
        const { state } = await response.json().catch(() => ({}))
        // Finished jobs are forgotten after a while.
        if (state !== 'failed' && state !== 'done' && response.status !== 404) return
        this.job = undefined
        if (this.here || this.closed) return
      }
      const response = await fetch('/api/calls/voice', { method: 'POST', headers: this.headers, body: JSON.stringify({ token: this.tokens.voice }) })
      const data = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(data.detail || 'The cloned voice could not start.')
      if (this.closed) this.cancel(data.id)
      else this.job = data.id
    } catch (error) {
      if (!this.closed) this.events.onError(error instanceof Error ? error : new Error(String(error)))
    } finally {
      this.asking = false
    }
  }

  private cancel(id: string) {
    void fetch(`/api/calls/voice?id=${id}`, { method: 'DELETE', headers: this.headers, keepalive: true }).catch(() => undefined)
  }

  make(text: string, signal: AbortSignal) {
    return new Promise<ArrayBuffer>((resolve, reject) => {
      if (!this.ready || signal.aborted) return reject(new Error('The cloned voice is not ready.'))
      const id = crypto.randomUUID()
      const drop = () => {
        this.send(JSON.stringify({ type: 'drop', id }))
        finish()
        reject(new DOMException('Stopped', 'AbortError'))
      }
      const finish = () => { this.waiting.delete(id); signal.removeEventListener('abort', drop) }
      this.waiting.set(id, { done: sound => { finish(); resolve(sound) }, fail: error => { finish(); reject(error) } })
      signal.addEventListener('abort', drop, { once: true })
      this.send(JSON.stringify({ type: 'say', id, text }))
    })
  }

  close = () => {
    if (this.closed) return
    this.send(JSON.stringify({ type: 'end' }))
    this.closed = true
    this.ready = false
    removeEventListener('pagehide', this.hide)
    this.timers.forEach(clearInterval)
    clearTimeout(this.leaving)
    if (this.job) this.cancel(this.job)
    this.waiting.forEach(({ fail }) => fail(new Error('The call ended.')))
    const { socket } = this
    this.socket = undefined
    // Leaves a moment for the last message to go out.
    setTimeout(() => socket?.close(), 300)
  }
}
