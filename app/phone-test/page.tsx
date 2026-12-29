'use client'

import { useEffect, useRef, useState } from 'react'
import { Copy, Download, Loader2, Mic2, Trash2, Upload, Volume2 } from 'lucide-react'
import {
  BACKUP_FILES, deleteModel, downloadModel, extractReference, learnVoice, SAMPLE_RATE, speak, storedBytes, TOTAL_BYTES,
  toWav, type Job, type StageHooks, type Voice,
} from '@/lib/phone-voice'
import { clearState, loadState, saveState } from '@/lib/phone-store'

type Reference = { name: string; audio: Float32Array; voice?: Voice }

const MAX_TEXT = 200
const RUNNING_KEY = 'phone-test-running'
const REPORT_KEY = 'phone-test-report'
const CONTINUE_KEY = 'phone-test-continue'
const CRASHES_KEY = 'phone-test-crashes'
const gb = (bytes: number) => `${(bytes / 1e9).toFixed(2)} GB`

export default function PhoneTest() {
  const [ready, setReady] = useState<boolean | null>(null)
  const [bytes, setBytes] = useState(0)
  const [busy, setBusy] = useState('')
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  const [report, setReport] = useState<string[]>([])
  const [hasGpu, setHasGpu] = useState(false)
  const [useGpu, setUseGpu] = useState(false)
  const [reference, setReference] = useState<(Reference & { url: string }) | null>(null)
  const [job, setJob] = useState<Job | null>(null)
  const [text, setText] = useState('I never said this. My phone copied my voice by itself.')
  const [result, setResult] = useState('')
  const [copied, setCopied] = useState(false)
  const fileInput = useRef<HTMLInputElement>(null)
  const backupInput = useRef<HTMLInputElement>(null)
  const lines = useRef<string[]>([])

  // The report is kept in storage so stage timings survive a crash.
  const note = (line: string) => {
    lines.current = [...lines.current, line].slice(-60)
    setReport(lines.current)
    localStorage.setItem(REPORT_KEY, JSON.stringify(lines.current))
  }

  const booted = useRef(false)
  useEffect(() => {
    if (booted.current) return
    booted.current = true
    void (async () => {
      lines.current = JSON.parse(localStorage.getItem(REPORT_KEY) || '[]')
      // If the browser killed the page mid-run, the marker is still there.
      const crashed = localStorage.getItem(RUNNING_KEY)
      if (crashed) {
        localStorage.removeItem(RUNNING_KEY)
        note(`CLOSED DURING: ${crashed}`)
        // Try again by itself, but not forever if the same work keeps failing.
        const crashes = Number(localStorage.getItem(CRASHES_KEY) || 0) + 1
        localStorage.setItem(CRASHES_KEY, String(crashes))
        if (crashes <= 2) localStorage.setItem(CONTINUE_KEY, '1')
        else setError(`The page keeps closing during: ${crashed}. Please send me the report below.`)
      }
      const resume = localStorage.getItem(CONTINUE_KEY)
      localStorage.removeItem(CONTINUE_KEY)
      let gpu = false
      try {
        gpu = Boolean(await (navigator as Navigator & { gpu?: { requestAdapter(): Promise<unknown> } }).gpu?.requestAdapter())
      } catch { /* no GPU access */ }
      setHasGpu(gpu)
      setUseGpu(gpu)
      note(`GPU ${gpu ? 'yes' : 'no'}, multi-core ${crossOriginIsolated ? 'yes' : 'no'}, cores ${navigator.hardwareConcurrency}`)
      note(navigator.userAgent)
      try {
        const stored = await storedBytes()
        setBytes(stored.onDevice)
        setReady(stored.ready === TOTAL_BYTES)
        const saved = await loadState<Reference>('reference')
        if (saved) setReference({ ...saved, url: URL.createObjectURL(toWav(saved.audio)) })
        const unfinished = await loadState<Job>('job')
        if (unfinished && saved) {
          setJob(unfinished)
          setText(unfinished.text)
        }
        // Once started, setup and speech carry on without another tap.
        if (stored.onDevice > 0 && stored.ready < TOTAL_BYTES) await download()
        else if (resume && unfinished && saved && stored.ready === TOTAL_BYTES) await generate(unfinished, saved)
      } catch {
        setReady(false)
        setError('This browser will not let the page store files. Turn off Private Browsing and reload.')
      }
    })()
  }, [])

  const hooks: StageHooks = {
    log: line => {
      setStatus(line)
      const stage = localStorage.getItem(RUNNING_KEY)
      if (stage) localStorage.setItem(RUNNING_KEY, `${stage.split(' - ')[0]} - ${line}`)
      if (/fail|warning|reader/i.test(line)) note(line)
    },
    onStage: name => localStorage.setItem(RUNNING_KEY, name),
    onStageDone: (name, seconds, device) => note(`${name}: ${seconds.toFixed(1)}s on ${device}`),
  }

  async function run(label: string, action: () => Promise<void>) {
    setBusy(label)
    setError('')
    setStatus('')
    let lock: { release(): Promise<void> } | undefined
    try {
      // Keep the screen on: iPhones pause the page when they lock.
      lock = await navigator.wakeLock?.request('screen').catch(() => undefined)
      await action()
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      setError(message)
      note(`ERROR: ${message}`)
    } finally {
      localStorage.removeItem(RUNNING_KEY)
      await lock?.release().catch(() => undefined)
      setBusy('')
      setStatus('')
    }
  }

  const download = (files: File[] = []) => run('download', async () => {
    const started = performance.now()
    await downloadModel(setBytes, files)
    note(`Model ${files.length ? 'loaded from Files' : 'downloaded'}: ${((performance.now() - started) / 1000).toFixed(0)}s`)
    setReady(true)
  })

  const loadBackup = (files: File[]) => {
    if (!files.length) return
    const missing = BACKUP_FILES.filter(({ size }) => !files.some(file => file.size === size))
    if (missing.length === BACKUP_FILES.length) return setError('Those are not the model files. Pick the files saved with the links above.')
    void download(files)
  }

  const choose = (file?: File) => file && run('file', async () => {
    const audio = await extractReference(file, hooks.log)
    if (reference) URL.revokeObjectURL(reference.url)
    setJob(null)
    await clearState('job')
    await saveState('reference', { name: file.name, audio })
    setReference({ name: file.name, audio, url: URL.createObjectURL(toWav(audio)) })
    note(`Voice clip: ${(audio.length / SAMPLE_RATE).toFixed(1)}s from .${file.name.split('.').pop()}`)
  })

  const generate = (unfinished?: Job, from: Reference | null = reference) => from && run('speak', async () => {
    const started = performance.now()
    const save = async (next: Job) => { await saveState('job', next); setJob(next) }
    const current = unfinished ?? { text, gpu: useGpu }
    if (!unfinished) localStorage.removeItem(CRASHES_KEY)
    await save(current)
    if (!from.voice) {
      const voice = await learnVoice(from.audio, hooks)
      await saveState('reference', { name: from.name, audio: from.audio, voice })
      // Reloading hands this stage's memory back to the phone before the next one.
      localStorage.removeItem(RUNNING_KEY)
      localStorage.setItem(CONTINUE_KEY, '1')
      location.reload()
      await new Promise(() => {})
      return
    }
    const samples = await speak(current, from.voice, save, hooks)
    await clearState('job')
    localStorage.removeItem(CRASHES_KEY)
    setJob(null)
    if (result) URL.revokeObjectURL(result)
    setResult(URL.createObjectURL(toWav(samples)))
    note(`DONE: ${(samples.length / SAMPLE_RATE).toFixed(1)}s of audio in ${((performance.now() - started) / 1000).toFixed(0)}s`)
  })

  return (
    <main className="studio-shell">
      <div className="studio-frame phone-test">
        <header className="studio-header">
          <div className="brand-lockup">
            <span className="brand-mark"><Mic2 size={20} /></span>
            <h1>Phone Test</h1>
          </div>
        </header>
        <p className="phone-note">Copies a voice using only this phone. Your video never leaves it.</p>

        <section className="studio-section">
          <h2>1. Get the voice model</h2>
          {ready ? (
            <div className="phone-row">
              <span>Saved on this phone ({gb(TOTAL_BYTES)})</span>
              <button className="danger-button" type="button" disabled={Boolean(busy)} onClick={() => run('delete', async () => { await deleteModel(); setBytes(0); setReady(false) })}>
                <Trash2 size={15} />Remove
              </button>
            </div>
          ) : (
            <>
              <p className="phone-note">{gb(TOTAL_BYTES)}, saved on this phone. If it stops, it carries on from where it was.</p>
              <button className="primary-button" type="button" disabled={ready === null || Boolean(busy)} onClick={() => download()}>
                {busy === 'download' ? <Loader2 className="spin" size={16} /> : <Download size={16} />}
                {busy === 'download' ? `${gb(bytes)} of ${gb(TOTAL_BYTES)}` : bytes ? `Continue download (${gb(bytes)} saved)` : 'Download model'}
              </button>
              <details className="phone-backup">
                <summary>Keep a copy in the Files app</summary>
                <p className="phone-note">Save these {BACKUP_FILES.length} files once. If this page ever loses the model, load them back without downloading.</p>
                {BACKUP_FILES.map(({ file, size, link }) => <a key={file} href={link} target="_blank" rel="noreferrer">{file} ({(size / 1e6).toFixed(0)} MB)</a>)}
                <input ref={backupInput} className="sr-only" type="file" multiple aria-label="Model files" onChange={event => { loadBackup([...(event.target.files || [])]); event.target.value = '' }} />
                <button className="secondary-button" type="button" disabled={ready === null || Boolean(busy)} onClick={() => backupInput.current?.click()}><Upload size={16} />Load from Files</button>
              </details>
              {busy === 'download' && <div className="progress-track" aria-label="Download progress"><span style={{ width: `${(bytes / TOTAL_BYTES) * 100}%` }} /></div>}
            </>
          )}
        </section>

        <section className="studio-section">
          <h2>2. Choose a video or recording</h2>
          <p className="phone-note">10 seconds of one person talking, no music. Use your own voice, or one you have permission to copy.</p>
          <input ref={fileInput} className="sr-only" type="file" accept="video/*,audio/*,.mkv" aria-label="Video or recording" onChange={event => { void choose(event.target.files?.[0]); event.target.value = '' }} />
          <button className="secondary-button" type="button" disabled={Boolean(busy)} onClick={() => fileInput.current?.click()}>
            {busy === 'file' ? <Loader2 className="spin" size={16} /> : <Upload size={16} />}Choose file
          </button>
          {reference && <><p className="phone-note">{reference.name}: {reference.voice ? 'voice learned and saved' : 'this is the voice I will copy'}</p><audio controls src={reference.url} /></>}
        </section>

        <section className="studio-section">
          <h2>3. Make it speak</h2>
          <textarea className="text-editor" aria-label="Text to speak" value={text} maxLength={MAX_TEXT} rows={3} disabled={Boolean(busy)} onChange={event => setText(event.target.value)} />
          <p className="phone-note">{text.length}/{MAX_TEXT} · English works best</p>
          <label className="phone-check">
            <input type="checkbox" checked={useGpu} disabled={!hasGpu || Boolean(busy)} onChange={event => setUseGpu(event.target.checked)} />
            Use the phone&apos;s graphics chip{hasGpu ? '' : ' (not available here)'}
          </label>
          {job && busy !== 'speak' && (
            <button className="primary-button" type="button" disabled={!ready || !reference || Boolean(busy)} onClick={() => generate(job)}>
              <Volume2 size={16} />Continue where it stopped
            </button>
          )}
          <button className={job && busy !== 'speak' ? 'secondary-button' : 'primary-button'} type="button" disabled={!ready || !reference || !text.trim() || Boolean(busy)} onClick={() => generate()}>
            {busy === 'speak' ? <Loader2 className="spin" size={16} /> : <Volume2 size={16} />}
            {busy === 'speak' ? 'Working…' : job ? 'Start over' : 'Speak in this voice'}
          </button>
          {status && <p className="phone-note" role="status">{status}</p>}
          {result && <><audio controls src={result} /><a className="secondary-button" href={result} download="my-voice.wav"><Download size={15} />Save</a></>}
        </section>

        {error && <p className="phone-error" role="alert">{error}</p>}

        <section className="studio-section">
          <div className="phone-row">
            <h2>Report</h2>
            <button className="secondary-button" type="button" onClick={async () => { await navigator.clipboard.writeText(report.join('\n')); setCopied(true); setTimeout(() => setCopied(false), 1500) }}>
              <Copy size={15} />{copied ? 'Copied' : 'Copy'}
            </button>
          </div>
          <pre className="phone-report">{report.join('\n')}</pre>
        </section>
      </div>
    </main>
  )
}
