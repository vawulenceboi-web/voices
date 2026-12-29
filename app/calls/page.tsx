'use client'

import { useEffect, useState } from 'react'
import { Copy, Lock, Mic, MicOff, Phone, PhoneOff } from 'lucide-react'
import { STATE_TEXT, useCall } from '@/lib/call/use-call'

// Shared with the clips app, so one passcode opens both.
const PASSCODE_KEY = 'clips-passcode'

/** The recruiter's side. Transcript and suggestions will join this page. */
export default function HostCall() {
  const [passcode, setPasscode] = useState<string | null>(null)
  const [entry, setEntry] = useState('')
  const [invite, setInvite] = useState('')
  const [problem, setProblem] = useState('')
  const [copied, setCopied] = useState(false)
  const { state, muted, error, start, end, toggleMute, speaker } = useCall('host')
  useEffect(() => setPasscode(localStorage.getItem(PASSCODE_KEY) || ''), [])
  const active = state !== 'idle' && state !== 'ended'

  const begin = async () => {
    setProblem('')
    const response = await fetch('/api/calls', { method: 'POST', headers: { 'x-passcode': passcode || '' } }).catch(() => undefined)
    const data = await response?.json().catch(() => undefined)
    if (response?.status === 401) {
      localStorage.removeItem(PASSCODE_KEY)
      setPasscode('')
    }
    if (!response?.ok) return setProblem(data?.detail || 'Could not start a call. Try again.')
    setInvite(`${location.origin}/call#${data.guest}`)
    await start(data.host)
  }

  const copy = async () => {
    await navigator.clipboard.writeText(invite)
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }

  return (
    <main className="studio-shell">
      <div className="studio-frame phone-test">
        <header className="studio-header"><div className="brand-lockup"><span className="brand-mark"><Phone size={20} /></span><h1>Calls</h1></div></header>
        {passcode === '' && (
          <form className="studio-section" onSubmit={event => { event.preventDefault(); localStorage.setItem(PASSCODE_KEY, entry.trim()); setPasscode(entry.trim()); setProblem('') }}>
            <h2>Enter your passcode</h2>
            <input className="text-editor clip-input" type="password" aria-label="Passcode" autoComplete="current-password" value={entry} onChange={event => setEntry(event.target.value)} />
            <button className="primary-button" type="submit" disabled={!entry.trim()}><Lock size={16} />Unlock</button>
          </form>
        )}
        {passcode && (
          <section className="studio-section">
            <h2 aria-live="polite">{STATE_TEXT[state] || 'Start a call'}</h2>
            {!active && <button className="primary-button" type="button" onClick={() => void begin()}><Phone size={16} />New call</button>}
            {active && (
              <>
                {state !== 'live' && <><p className="phone-note">Send this link to the candidate. It works for 24 hours, while this page is open.</p><button className="secondary-button" type="button" onClick={() => void copy()}><Copy size={16} />{copied ? 'Copied' : 'Copy invite link'}</button></>}
                <button className="secondary-button" type="button" onClick={toggleMute}>{muted ? <MicOff size={16} /> : <Mic size={16} />}{muted ? 'Unmute' : 'Mute'}</button>
                <button className="danger-button" type="button" onClick={end}><PhoneOff size={16} />End call</button>
              </>
            )}
          </section>
        )}
        <audio ref={speaker} autoPlay playsInline />
        {(problem || error) && <p className="phone-error" role="alert">{problem || error}</p>}
      </div>
    </main>
  )
}
