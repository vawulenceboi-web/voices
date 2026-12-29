'use client'

import { useEffect, useRef, useState } from 'react'
import { Copy, Download, Loader2, Mic2, Trash2, Upload, Volume2 } from 'lucide-react'
import {
  deleteModel, downloadModel, extractReference, learnVoice, modelIsDownloaded, SAMPLE_RATE, speak, TOTAL_BYTES, toWav,
  type StageHooks, type Voice,
} from '@/lib/phone-voice'

const MAX_TEXT = 200
const RUNNING_KEY = 'phone-test-running'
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
  const [reference, setReference] = useState<{ name: string; audio: Float32Array; url: string } | null>(null)
  const [text, setText] = useState('I never said this. My phone copied my voice by itself.')
  const [result, setResult] = useState('')
  const [copied, setCopied] = useState(false)
  const voice = useRef<Voice | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)

  const note = (line: string) => setReport(lines => [...lines, line])

  useEffect(() => {
    void (async () => {
      // If the browser killed the page mid-run, the marker is still there.
      const crashed = localStorage.getItem(RUNNING_KEY)
      if (crashed) {
        localStorage.removeItem(RUNNING_KEY)
        setError(`Last time the page closed during: ${crashed}. The phone probably ran out of memory. Please send me the report below.`)
        note(`CLOSED DURING: ${crashed}`)
      }
      let gpu = false
      try {
        gpu = Boolean(await (navigator as Navigator & { gpu?: { requestAdapter(): Promise<unknown> } }).gpu?.requestAdapter())
      } catch { /* no GPU access */ }
      setHasGpu(gpu)
      setUseGpu(gpu)
      note(`GPU ${gpu ? 'yes' : 'no'}, multi-core ${crossOriginIsolated ? 'yes' : 'no'}, cores ${navigator.hardwareConcurrency}`)
      note(navigator.userAgent)
      try {
        setReady(await modelIsDownloaded())
      } catch {
        setReady(false)
        setError('This browser will not let the page store files. Turn off Private Browsing and reload.')
      }
    })()
  }, [])

  const hooks: StageHooks = {
    log: line => { setStatus(line); if (/fail|warning|reader/i.test(line)) note(line) },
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

  const download = () => run('download', async () => {
    const started = performance.now()
    await downloadModel(setBytes)
    note(`Download: ${((performance.now() - started) / 1000).toFixed(0)}s`)
    setReady(true)
  })

  const choose = (file?: File) => file && run('file', async () => {
    voice.current = null
    if (reference) URL.revokeObjectURL(reference.url)
    setReference(null)
    const audio = await extractReference(file, hooks.log)
    setReference({ name: file.name, audio, url: URL.createObjectURL(toWav(audio)) })
    note(`Voice clip: ${(audio.length / SAMPLE_RATE).toFixed(1)}s from .${file.name.split('.').pop()}`)
  })

  const generate = () => reference && run('speak', async () => {
    const started = performance.now()
    voice.current ??= await learnVoice(reference.audio, hooks)
    const samples = await speak(text, voice.current, useGpu, hooks)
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
              <p className="phone-note">One download of {gb(TOTAL_BYTES)}. Use Wi-Fi and keep this page open.</p>
              <button className="primary-button" type="button" disabled={ready === null || Boolean(busy)} onClick={download}>
                {busy === 'download' ? <Loader2 className="spin" size={16} /> : <Download size={16} />}
                {busy === 'download' ? `${gb(bytes)} of ${gb(TOTAL_BYTES)}` : 'Download model'}
              </button>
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
          {reference && <><p className="phone-note">{reference.name}: this is the voice I will copy</p><audio controls src={reference.url} /></>}
        </section>

        <section className="studio-section">
          <h2>3. Make it speak</h2>
          <textarea className="text-editor" aria-label="Text to speak" value={text} maxLength={MAX_TEXT} rows={3} disabled={Boolean(busy)} onChange={event => setText(event.target.value)} />
          <p className="phone-note">{text.length}/{MAX_TEXT} · English works best</p>
          <label className="phone-check">
            <input type="checkbox" checked={useGpu} disabled={!hasGpu || Boolean(busy)} onChange={event => setUseGpu(event.target.checked)} />
            Use the phone&apos;s graphics chip{hasGpu ? '' : ' (not available here)'}
          </label>
          <button className="primary-button" type="button" disabled={!ready || !reference || !text.trim() || Boolean(busy)} onClick={generate}>
            {busy === 'speak' ? <Loader2 className="spin" size={16} /> : <Volume2 size={16} />}
            {busy === 'speak' ? 'Working…' : 'Speak in this voice'}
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
