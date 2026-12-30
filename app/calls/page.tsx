'use client'

import { useEffect, useRef, useState } from 'react'
import { ChevronDown, Copy, Lock, Mic, MicOff, Phone, PhoneOff, RefreshCw, Sparkles, Square, Volume2 } from 'lucide-react'
import { AppTabs } from '@/components/app-tabs'
import { DocumentField } from '@/components/document-field'
import { PacePicker } from '@/components/pace-picker'
import { VoicePreview } from '@/components/voice-preview'
import { PASSCODE_KEY, type SavedVoice, toBase64, VOICES } from '@/lib/clip-client'
import { loadPace } from '@/lib/pace'
import { toWav } from '@/lib/phone-voice'
import { loadState } from '@/lib/phone-store'
import { startCall, type Brief } from '@/lib/call/service'
import { useAssistant } from '@/lib/call/use-assistant'
import { STATE_TEXT, useCall } from '@/lib/call/use-call'

const BRIEF_KEY = 'call-brief'
const VOICE_KEY = 'call-voice'
const EMPTY: Brief = { job: '', resume: '' }
const FIELDS: { key: keyof Brief; label: string; hint: string; note?: string }[] = [
  { key: 'job', label: 'Job details', hint: 'Or paste the job post. Add pay, location, visas, notice period and interview steps.' },
  { key: 'resume', label: 'Candidate résumé', hint: 'Or paste the text', note: 'The file stays on this device and is not saved. Its text goes to the AI for suggestions during the call.' },
]
const CLONE_TEXT = { off: '', waiting: 'Cloned voice: starts when the candidate joins', warming: 'Cloned voice: getting ready. Use your microphone until then.', ready: 'Cloned voice: ready', failed: 'Cloned voice: not available, use your microphone' }

/** The recruiter's private dashboard. Nothing here is spoken unless they choose it. */
export default function HostCall() {
  const [passcode, setPasscode] = useState<string | null>(null)
  const [entry, setEntry] = useState('')
  const [brief, setBrief] = useState(EMPTY)
  const [voices, setVoices] = useState<SavedVoice[]>([])
  const [voiceId, setVoiceId] = useState('')
  const [allowed, setAllowed] = useState(false)
  const [invite, setInvite] = useState('')
  const [reply, setReply] = useState('')
  const [notice, setNotice] = useState('')
  const [pace, setPace] = useState(1)
  const [copied, setCopied] = useState('')
  const assistant = useAssistant()
  const begun = useRef({ token: '', voice: undefined as string | undefined })
  const call = useCall('host', {
    onMicrophone: microphone => assistant.open(microphone, begun.current.token, brief, passcode || '', begun.current.voice, call.voice),
    onRemote: assistant.hear,
    mix: assistant.mix,
    onEnd: assistant.close,
  })
  const chosen = voices.find(voice => voice.id === voiceId)
  const active = call.state !== 'idle' && call.state !== 'ended'
  const speaking = assistant.voiceState !== 'idle'
  const { connected } = assistant
  useEffect(() => connected(call.state === 'live'), [connected, call.state])
  const canSpeak = call.state === 'live' && assistant.clone === 'ready'
  const scroller = useRef<HTMLDivElement>(null)

  useEffect(() => {
    setPace(loadPace())
    setPasscode(localStorage.getItem(PASSCODE_KEY) || '')
    try {
      // Pay and policies used to have boxes of their own.
      const { job, pay, policies } = JSON.parse(localStorage.getItem(BRIEF_KEY) || '{}')
      setBrief({ ...EMPTY, job: [job, pay && `Pay: ${pay}`, policies].filter(Boolean).join('\n') })
    } catch { /* start empty */ }
    void loadState<SavedVoice[]>(VOICES).then(saved => {
      const list = saved || []
      setVoices(list)
      // The last choice comes back, but permission is asked for every time.
      const last = localStorage.getItem(VOICE_KEY) || ''
      if (list.some(voice => voice.id === last)) setVoiceId(last)
    }).catch(() => undefined)
  }, [])
  // Only the transcript scrolls. Moving the page would pull the replies away.
  useEffect(() => { if (scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight }, [assistant.lines])

  const edit = (key: keyof Brief, value: string) => {
    const next = { ...brief, [key]: value }
    setBrief(next)
    // The résumé belongs to someone else, so it is never kept.
    localStorage.setItem(BRIEF_KEY, JSON.stringify({ ...next, resume: '' }))
  }

  const begin = async () => {
    setNotice('')
    const response = await startCall(passcode || '').catch(() => undefined)
    const data = await response?.json().catch(() => undefined)
    if (response?.status === 401) {
      localStorage.removeItem(PASSCODE_KEY)
      setPasscode('')
    }
    if (!response?.ok) return setNotice(data?.detail || 'Could not start a call. Try again.')
    begun.current = { token: data.host, voice: chosen && await toBase64(toWav(chosen.audio)) }
    setInvite(`${location.origin}/call#${data.guest}`)
    await call.start(data.host)
  }

  const copy = async (what: string, text: string) => {
    await navigator.clipboard.writeText(text)
    setCopied(what)
    setTimeout(() => setCopied(''), 1500)
  }

  const say = (text: string) => {
    setReply('')
    void assistant.say(text)
  }

  const transcript = () => assistant.lines.filter(line => line.text).map(line => `${line.who === 'candidate' ? 'Candidate' : 'Recruiter'}: ${line.text}`).join('\n')

  return (
    <main className="studio-shell glass">
      <div className={`studio-frame ${active ? 'call-live' : 'phone-test'}`}>
        <header className="studio-header">
          <div className="brand-lockup"><span className="brand-mark"><Phone size={20} /></span><h1>Calls</h1></div>
          {active && (
            <div className="call-bar">
              <span className={`call-status ${call.state}`} aria-live="polite">{STATE_TEXT[call.state]}</span>
              <button className="secondary-button" type="button" onClick={call.toggleMute}>{call.muted ? <MicOff size={16} /> : <Mic size={16} />}{call.muted ? 'Unmute' : 'Mute'}</button>
              <button className="danger-button" type="button" onClick={call.end}><PhoneOff size={16} />End call</button>
            </div>
          )}
        </header>
        {(notice || call.error || assistant.problem) && <p className="phone-error call-alert" role="alert">{notice || call.error || assistant.problem}</p>}
        {!active && <AppTabs current="/calls" />}

        {passcode === '' && (
          <form className="studio-section" onSubmit={event => { event.preventDefault(); localStorage.setItem(PASSCODE_KEY, entry.trim()); setPasscode(entry.trim()); setNotice('') }}>
            <h2>Enter your passcode</h2>
            <input className="text-editor clip-input" type="password" aria-label="Passcode" autoComplete="current-password" value={entry} onChange={event => setEntry(event.target.value)} />
            <button className="primary-button" type="submit" disabled={!entry.trim()}><Lock size={16} />Unlock</button>
          </form>
        )}

        {passcode && !active && (
          <>
            {call.state === 'ended' && (
              <section className="studio-section">
                <h2>Call ended</h2>
                {assistant.lines.some(line => line.text) && <><p className="phone-note">The transcript disappears when you leave this page.</p><button className="secondary-button" type="button" onClick={() => void copy('transcript', transcript())}><Copy size={16} />{copied === 'transcript' ? 'Copied' : 'Copy transcript'}</button></>}
              </section>
            )}
            <section className="studio-section">
              <h2>Your voice</h2>
              <label className="call-field">Cloned voice
                <select value={voiceId} onChange={event => { setVoiceId(event.target.value); setAllowed(false); localStorage.setItem(VOICE_KEY, event.target.value) }}>
                  <option value="">Microphone only</option>
                  {voices.map(voice => <option key={voice.id} value={voice.id}>{voice.name}</option>)}
                </select>
              </label>
              {!voices.length && <p className="phone-note">Add a voice in My Voice to use it here.</p>}
              {chosen && (
                <>
                  <VoicePreview key={chosen.id} voice={chosen} wide />
                  <PacePicker pace={pace} onChange={setPace} />
                  <p className="phone-note">What you say is turned into text and spoken again in this voice, so the candidate hears it a few seconds later. You can switch to your real voice during the call. The GPU is billed from when the candidate joins until about 3 minutes after the call.</p>
                  <label className="phone-check"><input type="checkbox" checked={allowed} onChange={event => setAllowed(event.target.checked)} />This is my voice, or I have permission to use it on calls</label>
                </>
              )}
              <button className="primary-button" type="button" disabled={Boolean(voiceId) && !allowed} onClick={() => void begin()}><Phone size={16} />New call</button>
            </section>
            <details className="studio-section call-brief">
              <summary><Sparkles size={18} /><span>Help the suggested replies<small>{brief.job.trim() || brief.resume.trim() ? 'Details added' : 'Optional'}</small></span><ChevronDown size={18} /></summary>
              <p className="phone-note">The AI answers the candidate&apos;s questions only from what you put here. Without it, it will suggest saying you will check.</p>
              {FIELDS.map(({ key, ...field }) => <DocumentField key={key} {...field} value={brief[key]} onChange={value => edit(key, value)} />)}
            </details>
          </>
        )}

        {active && (
          <>
            {call.state !== 'live' && (
              <section className="studio-section call-invite">
                <p className="phone-note">Send this link to the candidate and keep this page on screen. They must open it on a different phone or computer. It works for 24 hours. They will be told that AI is used before they join.</p>
                <button className="secondary-button" type="button" onClick={() => void copy('invite', invite)}><Copy size={16} />{copied === 'invite' ? 'Copied' : 'Copy invite link'}</button>
              </section>
            )}
            {assistant.clone !== 'off' && (
              <section className="studio-section call-talk">
                <h2>When you talk, they hear</h2>
                <div className="app-tabs" role="radiogroup" aria-label="When you talk, they hear">
                  <button type="button" role="radio" aria-checked={assistant.cloned} onClick={() => assistant.talkCloned(true)}>Cloned voice</button>
                  <button type="button" role="radio" aria-checked={!assistant.cloned} onClick={() => assistant.talkCloned(false)}>My real voice</button>
                </div>
                <p className="phone-note" aria-live="polite">{!assistant.cloned ? 'They hear your microphone directly.' : assistant.clone === 'ready' ? 'Say one or two sentences, then pause. They hear your cloned voice a few seconds later.' : 'They cannot hear you yet. Your cloned voice is getting ready. Tap My real voice to talk now.'}</p>
              </section>
            )}
            <div className="call-grid">
              <section className="studio-section call-transcript" aria-label="Transcript">
                <h2>Transcript</h2>
                <div className="call-lines" ref={scroller}>
                  {!assistant.lines.length && <p className="phone-note">What you both say will appear here.</p>}
                  {assistant.lines.map(line => (
                    <p key={line.id} className={`call-line ${line.who}${line.cloned ? ' cloned' : ''}${line.live ? ' live' : ''}`}>
                      <b>{line.who === 'candidate' ? 'Candidate' : line.cloned ? 'You (cloned voice)' : 'You'}</b>{line.text || '…'}
                    </p>
                  ))}
                </div>
                {call.state === 'live' && <button className="secondary-button" type="button" onClick={call.switchSound}><Volume2 size={16} />Can&apos;t hear them? Switch sound</button>}
                {call.state === 'live' && <p className="phone-note">Only for a silent call. If it rings or echoes, tap it again.</p>}
              </section>
              <section className="studio-section call-ideas" aria-label="Suggested replies">
                <div className="phone-row">
                  <h2><Sparkles size={18} />Suggested replies</h2>
                  <button className="icon-button small" type="button" aria-label="New suggestions" onClick={() => void assistant.ask(true)}><RefreshCw className={assistant.thinking ? 'spin' : ''} size={16} /></button>
                </div>
                {!assistant.ideas.length && <p className="phone-note">{assistant.thinking ? 'Thinking…' : 'Suggestions appear when the candidate pauses. Only you can see them.'}</p>}
                {assistant.ideas.map((idea, index) => (
                  <div key={index} className="call-idea">
                    <p>{idea}</p>
                    <div className="call-actions">
                      {assistant.clone !== 'off' && <button className="primary-button purple" type="button" disabled={!canSpeak} onClick={() => say(idea)}><Volume2 size={15} />Say it</button>}
                      <button className="secondary-button" type="button" onClick={() => setReply(idea)}>Edit</button>
                    </div>
                  </div>
                ))}
                <label className="call-field">Your reply
                  <textarea className="text-editor" rows={3} maxLength={1500} placeholder="Type, or tap Edit on a suggestion" value={reply} onChange={event => setReply(event.target.value)} />
                </label>
                {assistant.clone !== 'off' && (speaking
                  ? <button className="danger-button" type="button" onClick={assistant.hush}><Square size={15} />{assistant.voiceState === 'preparing' ? 'Cancel' : 'Stop talking'}</button>
                  : <button className="primary-button purple" type="button" disabled={!canSpeak || !reply.trim()} onClick={() => say(reply)}><Volume2 size={16} />Say in cloned voice</button>)}
                {assistant.clone !== 'off' && <PacePicker pace={pace} onChange={setPace} />}
                <p className="phone-note" aria-live="polite">{CLONE_TEXT[assistant.clone]}</p>
              </section>
            </div>
          </>
        )}
        <audio ref={call.speaker} autoPlay playsInline />
      </div>
    </main>
  )
}
