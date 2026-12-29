'use client'

import { useEffect, useRef, useState } from 'react'
import { Download, Loader2, Lock, Mic2, Plus, Trash2, Volume2 } from 'lucide-react'
import { AppTabs } from '@/components/app-tabs'
import { extractReference, SAMPLE_RATE, toWav } from '@/lib/phone-voice'
import { loadState, saveState } from '@/lib/phone-store'

type SavedVoice = { id: string; name: string; audio: Float32Array }

const MAX_TEXT = 3000
const PASSCODE_KEY = 'clips-passcode'
const JOB_KEY = 'clips-job'
const VOICES = 'clip-voices'
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

const toBase64 = (blob: Blob) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader()
  reader.onload = () => resolve(String(reader.result).split(',')[1])
  reader.onerror = () => reject(reader.error)
  reader.readAsDataURL(blob)
})

/** WAV opens in every app the clip might be shared to. */
async function decodeClip(base64: string) {
  const bytes = Uint8Array.from(atob(base64), character => character.charCodeAt(0))
  const audio = await new OfflineAudioContext(1, 1, SAMPLE_RATE).decodeAudioData(bytes.buffer)
  return toWav(audio.getChannelData(0))
}

class RequestError extends Error {
  constructor(public status: number, message: string) { super(message) }
}

async function call(path: string, passcode: string, body?: unknown) {
  const response = await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: { 'x-passcode': passcode, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store',
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new RequestError(response.status, data.detail || 'Something went wrong. Try again.')
  return data
}

export default function Clips() {
  const [loaded, setLoaded] = useState(false)
  const [passcode, setPasscode] = useState('')
  const [entry, setEntry] = useState('')
  const [voices, setVoices] = useState<SavedVoice[]>([])
  const [selected, setSelected] = useState('')
  const [text, setText] = useState('')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [result, setResult] = useState<{ url: string; file: File } | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const booted = useRef(false)

  useEffect(() => {
    if (booted.current) return
    booted.current = true
    void (async () => {
      const saved = localStorage.getItem(PASSCODE_KEY) || ''
      setPasscode(saved)
      try {
        let list = await loadState<SavedVoice[]>(VOICES)
        if (!list) {
          // Bring over the voice already chosen on the phone-only page.
          const reference = await loadState<{ name: string; audio: Float32Array }>('reference')
          list = reference ? [{ id: crypto.randomUUID(), name: 'My voice', audio: reference.audio }] : []
          if (list.length) await saveState(VOICES, list)
        }
        setVoices(list)
        setSelected(list[0]?.id || '')
        void navigator.storage?.persist?.()
      } catch {
        setError('This browser will not let the app save voices. Turn off Private Browsing and reload.')
      }
      setLoaded(true)
      // A clip that was being made when the app was closed is already paid for.
      const job = localStorage.getItem(JOB_KEY)
      if (saved && job) await run('Finding your last clip…', () => collect(job, saved))
    })()
  }, [])

  async function run(label: string, action: () => Promise<void>) {
    setBusy(label)
    setError('')
    try {
      await action()
    } catch (cause) {
      if (cause instanceof RequestError && cause.status === 401) {
        localStorage.removeItem(PASSCODE_KEY)
        setPasscode('')
      }
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy('')
    }
  }

  async function collect(id: string, code: string) {
    for (let failures = 0; ;) {
      let data
      try {
        data = await call(`/api/clips/${id}`, code)
        failures = 0
      } catch (cause) {
        const status = cause instanceof RequestError ? cause.status : 0
        if (status === 404) localStorage.removeItem(JOB_KEY)
        // Phones drop connections when switching apps, so give it a few tries.
        if ((status && status !== 502) || ++failures > 5) throw cause
        await wait(2000)
        continue
      }
      if (data.state === 'done') {
        const wav = await decodeClip(data.audio)
        const file = new File([wav], 'my-voice.wav', { type: 'audio/wav' })
        setResult(old => { if (old) URL.revokeObjectURL(old.url); return { url: URL.createObjectURL(file), file } })
        localStorage.removeItem(JOB_KEY)
        return
      }
      if (data.state === 'failed') {
        localStorage.removeItem(JOB_KEY)
        throw new Error(data.detail)
      }
      setBusy(data.state === 'speaking' ? 'Speaking…' : 'Starting the voice engine…')
      await wait(1500)
    }
  }

  const add = (file?: File) => file && run('Reading the voice…', async () => {
    const audio = await extractReference(file, () => {})
    const voice = { id: crypto.randomUUID(), name: file.name.replace(/\.[^.]+$/, '').slice(0, 40) || 'Voice', audio }
    const next = [...voices, voice]
    await saveState(VOICES, next)
    setVoices(next)
    setSelected(voice.id)
  })

  const rename = async (id: string, name: string) => {
    const next = voices.map(voice => voice.id === id ? { ...voice, name: name.slice(0, 40) } : voice)
    setVoices(next)
    await saveState(VOICES, next)
  }

  const remove = async (voice: SavedVoice) => {
    if (!confirm(`Delete "${voice.name}" from this phone?`)) return
    const next = voices.filter(item => item.id !== voice.id)
    await saveState(VOICES, next)
    setVoices(next)
    if (selected === voice.id) setSelected(next[0]?.id || '')
  }

  const speak = () => run('Starting the voice engine…', async () => {
    const voice = voices.find(item => item.id === selected)
    if (!voice) throw new Error('Choose a voice first.')
    const { id } = await call('/api/clips', passcode, { text, voice: await toBase64(toWav(voice.audio)) })
    localStorage.setItem(JOB_KEY, id)
    await collect(id, passcode)
  })

  const share = async () => {
    if (!result) return
    if (navigator.canShare?.({ files: [result.file] })) {
      await navigator.share({ files: [result.file] }).catch(() => undefined)
      return
    }
    const link = document.createElement('a')
    link.href = result.url
    link.download = result.file.name
    link.click()
  }

  const current = voices.find(voice => voice.id === selected)

  return (
    <main className="studio-shell glass">
      <div className="studio-frame phone-test">
        <header className="studio-header">
          <div className="brand-lockup">
            <span className="brand-mark"><Mic2 size={20} /></span>
            <h1>My Voice</h1>
          </div>
        </header>
        <AppTabs current="/clips" />

        {loaded && !passcode && (
          <form className="studio-section" onSubmit={event => { event.preventDefault(); localStorage.setItem(PASSCODE_KEY, entry.trim()); setPasscode(entry.trim()); setError('') }}>
            <h2>Enter your passcode</h2>
            <p className="phone-note">It stops other people from using your credit. This phone will remember it.</p>
            <input className="text-editor clip-input" type="password" aria-label="Passcode" autoComplete="current-password" value={entry} onChange={event => setEntry(event.target.value)} />
            <button className="primary-button" type="submit" disabled={!entry.trim()}><Lock size={16} />Unlock</button>
          </form>
        )}

        {loaded && passcode && (
          <>
            <section className="studio-section">
              <h2>Voice</h2>
              {voices.map(voice => (
                <label key={voice.id} className="phone-row clip-voice">
                  <input type="radio" name="voice" checked={voice.id === selected} disabled={Boolean(busy)} onChange={() => setSelected(voice.id)} />
                  <input className="clip-name" aria-label="Voice name" value={voice.name} onChange={event => void rename(voice.id, event.target.value)} />
                  <button className="danger-button" type="button" aria-label={`Delete ${voice.name}`} disabled={Boolean(busy)} onClick={() => void remove(voice)}><Trash2 size={15} /></button>
                </label>
              ))}
              <p className="phone-note">Add a video or recording with 10 seconds of one person talking and no music. Use your own voice, or one you have permission to copy.</p>
              <input ref={fileInput} className="sr-only" type="file" accept="video/*,audio/*,.mkv" aria-label="Video or recording" onChange={event => { void add(event.target.files?.[0]); event.target.value = '' }} />
              <button className="secondary-button" type="button" disabled={Boolean(busy)} onClick={() => fileInput.current?.click()}><Plus size={16} />Add a voice</button>
            </section>

            <section className="studio-section">
              <h2>What should it say?</h2>
              <textarea className="text-editor" aria-label="Text to speak" value={text} maxLength={MAX_TEXT} rows={5} disabled={Boolean(busy)} onChange={event => setText(event.target.value)} />
              <p className="phone-note">{text.length}/{MAX_TEXT} · English works best</p>
              <button className="primary-button purple" type="button" disabled={!current || !text.trim() || Boolean(busy)} onClick={speak}>
                {busy ? <Loader2 className="spin" size={16} /> : <Volume2 size={16} />}{busy || 'Speak'}
              </button>
              {result && <><audio controls src={result.url} /><button className="secondary-button" type="button" onClick={share}><Download size={15} />Save or share</button></>}
            </section>
          </>
        )}

        {error && <p className="phone-error" role="alert">{error}</p>}
      </div>
    </main>
  )
}
