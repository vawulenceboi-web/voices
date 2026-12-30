'use client'

import { useEffect, useRef, useState } from 'react'
import { Download, Loader2, Lock, MessageSquareQuote, Play, Plus, RefreshCw, Smartphone, Square, Trash2, Volume2 } from 'lucide-react'
import { AppTabs } from '@/components/app-tabs'
import { PacePicker } from '@/components/pace-picker'
import { call, decodeClip, PASSCODE_KEY, RequestError, type SavedVoice, toBase64, VOICES, wait } from '@/lib/clip-client'
import { changeLines, isReady, learnedKey, loadLines, MAX_LINE, MAX_LINES, type PreparedLine, STARTERS } from '@/lib/lines'
import { changePace, loadPace } from '@/lib/pace'
import { clearState, loadState, saveState } from '@/lib/phone-store'
import { downloadModel, type Job, learnVoice, SAMPLE_RATE, speak, type StageHooks, storedBytes, TOTAL_BYTES, toWav, type Voice } from '@/lib/phone-voice'

const VOICE_KEY = 'call-voice'
const WORK = 'line-work'
// Survive a reload, so a crash is noticed and a planned reload carries on.
const RUNNING_KEY = 'lines-running'
const CONTINUE_KEY = 'lines-continue'
const NO_CHIP_KEY = 'lines-no-chip'
const TIME_KEY = 'lines-seconds'
const SLOW_MS = 25_000
type Work = { lineId: string; job: Job }
const gb = (bytes: number) => `${(bytes / 1e9).toFixed(2)} GB`

/** Sentences made ahead in a cloned voice, to play in calls with no wait. */
export default function Lines() {
  const [loaded, setLoaded] = useState(false)
  const [passcode, setPasscode] = useState('')
  const [entry, setEntry] = useState('')
  const [voices, setVoices] = useState<SavedVoice[]>([])
  const [voiceId, setVoiceId] = useState('')
  const [lines, setLines] = useState<PreparedLine[]>([])
  const [text, setText] = useState('')
  const [busy, setBusy] = useState<'' | 'gpu' | 'phone' | 'download'>('')
  const [status, setStatus] = useState('')
  const [detail, setDetail] = useState('')
  const [error, setError] = useState('')
  const [model, setModel] = useState({ ready: false, bytes: 0 })
  const [playing, setPlaying] = useState('')
  const [pace, setPace] = useState(1)
  const [took, setTook] = useState(0)
  const player = useRef<HTMLAudioElement>(null)
  const url = useRef('')
  const cancelled = useRef(false)
  const booted = useRef(false)

  const missing = lines.filter(line => !line.audio)
  const change = async (id: string, edit: (lines: PreparedLine[]) => PreparedLine[]) => setLines(await changeLines(id, edit))
  const patch = (id: string, lineId: string, values: Partial<PreparedLine>) => change(id, all => all.map(line => line.id === lineId ? { ...line, ...values } : line))

  useEffect(() => {
    if (booted.current) return
    booted.current = true
    void (async () => {
      const code = localStorage.getItem(PASSCODE_KEY) || ''
      setPasscode(code)
      setPace(loadPace())
      setTook(Number(localStorage.getItem(TIME_KEY)) || 0)
      const crashed = localStorage.getItem(RUNNING_KEY)
      const resume = localStorage.getItem(CONTINUE_KEY)
      localStorage.removeItem(RUNNING_KEY)
      localStorage.removeItem(CONTINUE_KEY)
      if (crashed) {
        // Never restarts by itself: Safari blocks a page that crashes in a loop.
        if (crashed.includes('(GPU)')) localStorage.setItem(NO_CHIP_KEY, '1')
        setError('The page closed while a line was being made. Nothing is lost. Tap Make on this phone to carry on.')
      }
      try {
        const list = await loadState<SavedVoice[]>(VOICES) || []
        setVoices(list)
        const last = resume || localStorage.getItem(VOICE_KEY) || ''
        const voice = list.find(item => item.id === last) || list[0]
        const saved = voice ? await loadLines(voice.id) : []
        setVoiceId(voice?.id || '')
        setLines(saved)
        setLoaded(true)
        const stored = await storedBytes().catch(() => ({ ready: 0, onDevice: 0 }))
        const ready = stored.ready === TOTAL_BYTES
        setModel({ ready, bytes: stored.onDevice })
        if (!voice) return
        if (resume && !crashed && ready) return void makeOnPhone(voice)
        // Work that a GPU began before the page was closed is already paid for.
        if (code && saved.some(line => line.job)) void makeOnGpu(voice, code)
      } catch {
        setError('This browser will not let the app save lines. Turn off Private Browsing and reload.')
        setLoaded(true)
      }
    })()
    return () => URL.revokeObjectURL(url.current)
  }, [])

  async function run(what: typeof busy, action: () => Promise<void>) {
    setBusy(what)
    setError('')
    setStatus('')
    cancelled.current = false
    // A locked iPhone pauses the page.
    const lock = await navigator.wakeLock?.request('screen').catch(() => undefined)
    try {
      await action()
    } catch (cause) {
      if (cause instanceof RequestError && cause.status === 401) {
        localStorage.removeItem(PASSCODE_KEY)
        setPasscode('')
      }
      if (!cancelled.current) setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      localStorage.removeItem(RUNNING_KEY)
      void lock?.release().catch(() => undefined)
      setBusy('')
      setStatus('')
      setDetail('')
    }
  }

  /** One at a time, so only one GPU is started and paid for. */
  const makeOnGpu = (voice: SavedVoice, code: string) => run('gpu', async () => {
    const recording = await toBase64(toWav(voice.audio))
    for (;;) {
      const all = await loadLines(voice.id)
      const line = all.find(item => item.job) || all.find(item => !item.audio)
      if (!line || cancelled.current) return
      let { job } = line
      if (!job) {
        setStatus('Starting the voice engine…')
        job = (await call('/api/clips', code, { text: line.text, voice: recording })).id as string
        await patch(voice.id, line.id, { job })
      }
      const began = Date.now()
      for (let failures = 0; ;) {
        if (cancelled.current) {
          void fetch(`/api/clips/${job}`, { method: 'DELETE', headers: { 'x-passcode': code } }).catch(() => undefined)
          await patch(voice.id, line.id, { job: undefined })
          return
        }
        let data
        try {
          data = await call(`/api/clips/${job}`, code)
          failures = 0
        } catch (cause) {
          const reply = cause instanceof RequestError ? cause.status : 0
          if (reply === 404) await patch(voice.id, line.id, { job: undefined })
          // Phones drop connections when switching apps, so give it a few tries.
          if ((reply && reply !== 502) || ++failures > 5) throw cause
          await wait(2000)
          continue
        }
        if (data.state === 'done') {
          await patch(voice.id, line.id, { audio: await decodeClip(data.audio), job: undefined })
          break
        }
        if (data.state === 'failed') {
          await patch(voice.id, line.id, { job: undefined })
          throw new Error(data.detail)
        }
        setStatus(data.state === 'speaking' ? 'Speaking…' : Date.now() - began < SLOW_MS ? 'Starting the voice engine…' : 'Waiting for a free GPU…')
        await wait(1500)
      }
    }
  })

  /** Reloading gives this step's memory back to the phone before the next. */
  const carryOn = async (id: string) => {
    localStorage.removeItem(RUNNING_KEY)
    localStorage.setItem(CONTINUE_KEY, id)
    location.reload()
    await new Promise(() => {})
  }

  const makeOnPhone = (voice: SavedVoice) => run('phone', async () => {
    const hooks: StageHooks = {
      // Slow steps must be seen to move, or they look stuck.
      log: text => setDetail(text.startsWith('Load') ? 'Loading the model' : text.replace(/ \(.* tokens\/s\)/, '')),
      onStage: name => { localStorage.setItem(RUNNING_KEY, name); setStatus(name.replace(/ \(.*/, '…')); setDetail('') },
      onStageDone: () => undefined,
    }
    setStatus('Getting ready…')
    const learned = await loadState<Voice>(learnedKey(voice.id))
    if (!learned) {
      await saveState(learnedKey(voice.id), await learnVoice(voice.audio, hooks))
      return carryOn(voice.id)
    }
    const line = (await loadLines(voice.id)).find(item => !item.audio && !item.job)
    if (!line) return
    const old = await loadState<Work>(WORK)
    const noChip = Boolean(localStorage.getItem(NO_CHIP_KEY))
    const chip = !noChip && Boolean(await (navigator as Navigator & { gpu?: { requestAdapter(): Promise<unknown> } }).gpu?.requestAdapter().catch(() => null))
    const job: Job = { ...(old?.lineId === line.id ? old.job : { text: line.text }), gpu: chip }
    const began = Date.now()
    const audio = await speak(job, learned, next => saveState(WORK, { lineId: line.id, job: next }), hooks)
    await patch(voice.id, line.id, { audio })
    await clearState(WORK)
    localStorage.setItem(TIME_KEY, String(Math.round((Date.now() - began) / 1000)))
    setTook(Math.round((Date.now() - began) / 1000))
    if ((await loadLines(voice.id)).some(item => !item.audio && !item.job)) await carryOn(voice.id)
  })

  const stop = () => {
    cancelled.current = true
    setStatus('Stopping…')
    if (busy === 'gpu') return
    // Finished steps are saved, so the next try starts from there.
    localStorage.removeItem(RUNNING_KEY)
    localStorage.removeItem(CONTINUE_KEY)
    location.reload()
  }

  const download = () => run('download', async () => {
    await downloadModel(bytes => setModel({ ready: false, bytes }))
    setModel({ ready: true, bytes: TOTAL_BYTES })
  })

  const choose = async (id: string) => {
    player.current?.pause()
    setVoiceId(id)
    localStorage.setItem(VOICE_KEY, id)
    setLines(await loadLines(id))
  }

  const add = (texts: string[]) => change(voiceId, all => {
    const fresh = texts.map(item => item.trim()).filter(item => item && !all.some(line => line.text === item))
    return [...all, ...fresh.map(item => ({ id: crypto.randomUUID(), text: item }))].slice(0, MAX_LINES)
  })

  const play = (line: PreparedLine) => {
    const audio = player.current!
    if (playing === line.id) return audio.pause()
    URL.revokeObjectURL(url.current)
    audio.src = url.current = URL.createObjectURL(toWav(changePace(line.audio!, SAMPLE_RATE, pace)))
    void audio.play().then(() => setPlaying(line.id)).catch(() => setPlaying(''))
  }

  const voice = voices.find(item => item.id === voiceId)
  const count = `${missing.length} ${missing.length === 1 ? 'line' : 'lines'}`

  return (
    <main className="studio-shell glass">
      <div className="studio-frame phone-test">
        <header className="studio-header">
          <div className="brand-lockup"><span className="brand-mark"><MessageSquareQuote size={20} /></span><h1>Lines</h1></div>
        </header>
        <AppTabs current="/lines" />
        {error && <p className="phone-error call-alert" role="alert">{error}</p>}

        {loaded && !passcode && (
          <form className="studio-section" onSubmit={event => { event.preventDefault(); localStorage.setItem(PASSCODE_KEY, entry.trim()); setPasscode(entry.trim()); setError('') }}>
            <h2>Enter your passcode</h2>
            <input className="text-editor clip-input" type="password" aria-label="Passcode" autoComplete="current-password" value={entry} onChange={event => setEntry(event.target.value)} />
            <button className="primary-button" type="submit" disabled={!entry.trim()}><Lock size={16} />Unlock</button>
          </form>
        )}

        {loaded && passcode && !voice && <section className="studio-section"><h2>Add a voice first</h2><p className="phone-note">Lines are made in a voice you saved in My Voice.</p></section>}

        {loaded && passcode && voice && (
          <>
            <section className="studio-section">
              <h2>Prepared lines</h2>
              <p className="phone-note">Make the things you often say now. In a call, tap one and the candidate hears it straight away, with no GPU.</p>
              <label className="call-field">Voice
                <select value={voiceId} disabled={Boolean(busy)} onChange={event => void choose(event.target.value)}>
                  {voices.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                </select>
              </label>
              {lines.map(line => (
                <div key={line.id} className="call-idea prepared">
                  <p>{line.text}</p>
                  <div className="prepared-actions">
                    <small>{line.audio ? 'Ready' : line.job ? 'Being made' : 'Not made yet'}</small>
                    {line.audio && <button className="secondary-button preview-small" type="button" aria-label={`${playing === line.id ? 'Stop' : 'Play'}: ${line.text}`} onClick={() => play(line)}>{playing === line.id ? <Square size={16} /> : <Play size={16} />}</button>}
                    {line.audio && <button className="secondary-button preview-small" type="button" aria-label={`Make again: ${line.text}`} disabled={Boolean(busy)} onClick={() => void patch(voiceId, line.id, { audio: undefined })}><RefreshCw size={16} /></button>}
                    <button className="danger-button preview-small" type="button" aria-label={`Delete: ${line.text}`} disabled={Boolean(busy)} onClick={() => void change(voiceId, all => all.filter(item => item.id !== line.id))}><Trash2 size={15} /></button>
                  </div>
                </div>
              ))}
              <label className="call-field">New line
                <textarea className="text-editor" rows={2} maxLength={MAX_LINE} value={text} disabled={Boolean(busy)} onChange={event => setText(event.target.value)} />
              </label>
              <button className="secondary-button" type="button" disabled={!text.trim() || Boolean(busy) || lines.length >= MAX_LINES} onClick={() => { void add([text]); setText('') }}><Plus size={16} />Add line</button>
              {!lines.length && <button className="secondary-button" type="button" onClick={() => void add(STARTERS)}><Plus size={16} />Add {STARTERS.length} common lines</button>}
              {lines.some(isReady) && <PacePicker pace={pace} onChange={setPace} />}
            </section>

            {(missing.length > 0 || busy) && (
              <section className="studio-section">
                <h2>{busy === 'download' ? 'Getting the voice model' : `Make ${count}`}</h2>
                {busy ? (
                  <>
                    <p className="phone-row make-status" role="status"><Loader2 className="spin" size={18} />{busy === 'download' ? `${gb(model.bytes)} of ${gb(TOTAL_BYTES)}` : status}</p>
                    {busy === 'phone' && detail && <p className="phone-note">{detail}</p>}
                    <p className="phone-note">{busy === 'gpu' ? 'Waiting for a GPU costs nothing. If you close this page, the line being made will be here when you come back.' : 'Keep this page open and the screen on. The page reloads by itself between steps.'}</p>
                    <button className="secondary-button" type="button" onClick={stop}><Square size={15} />Stop</button>
                  </>
                ) : (
                  <>
                    <button className="primary-button purple" type="button" onClick={() => void makeOnGpu(voice, passcode)}><Volume2 size={16} />Make on a GPU</button>
                    <p className="phone-note">Quick once a GPU is free. Uses a little RunPod credit.</p>
                    {model.ready
                      ? <button className="secondary-button" type="button" onClick={() => void makeOnPhone(voice)}><Smartphone size={16} />Make on this phone</button>
                      : <button className="secondary-button" type="button" onClick={() => void download()}><Download size={16} />{model.bytes ? 'Finish setting up this phone' : `Set up this phone (${gb(TOTAL_BYTES)})`}</button>}
                    <p className="phone-note">Free and needs no GPU, but slow: several minutes a line is normal.{took > 0 && ` The last one took ${took < 90 ? `${took} seconds` : `${Math.round(took / 60)} minutes`}.`}</p>
                  </>
                )}
              </section>
            )}
          </>
        )}
        <audio ref={player} onEnded={() => setPlaying('')} onPause={() => setPlaying('')} />
      </div>
    </main>
  )
}
