'use client'

import { useEffect, useState } from 'react'
import { Mic, MicOff, Phone, PhoneOff } from 'lucide-react'
import { STATE_TEXT, useCall } from '@/lib/call/use-call'

/** The candidate's side. The token is after the # so it is never sent to a server. */
export default function JoinCall() {
  const [token, setToken] = useState<string | null>(null)
  const [agreed, setAgreed] = useState(false)
  const { state, heard, muted, error, start, end, toggleMute, speaker } = useCall('guest')
  useEffect(() => setToken(location.hash.slice(1)), [])
  const active = state !== 'idle' && state !== 'ended'

  return (
    <main className="studio-shell glass">
      <div className="studio-frame phone-test">
        <header className="studio-header"><div className="brand-lockup"><span className="brand-mark"><Phone size={20} /></span><h1>Your call</h1></div></header>
        {error && <p className="phone-error call-alert" role="alert">{error}</p>}
        {token === '' && <p className="phone-error" role="alert">This link is incomplete. Ask for a new one.</p>}
        {token && !active && (
          <section className="studio-section">
            <h2>{state === 'ended' ? 'Call ended' : 'Before you join'}</h2>
            <ul className="call-notice">
              <li>You are talking with a real person. Their voice may be produced by AI.</li>
              <li>The call may be turned into text as you speak.</li>
              <li>AI may suggest replies to the person you are talking to.</li>
            </ul>
            <label className="phone-check"><input type="checkbox" checked={agreed} onChange={event => setAgreed(event.target.checked)} />I understand and agree</label>
            <button className="primary-button" type="button" disabled={!agreed} onClick={() => void start(token)}><Phone size={16} />{state === 'ended' ? 'Join again' : 'Join call'}</button>
          </section>
        )}
        {active && (
          <section className="studio-section">
            <h2 aria-live="polite">{state !== 'live' || heard === 'yes' ? STATE_TEXT[state] : heard === 'paused' ? 'One moment…' : STATE_TEXT.connecting}</h2>
            <button className="secondary-button" type="button" onClick={toggleMute}>{muted ? <MicOff size={16} /> : <Mic size={16} />}{muted ? 'Unmute' : 'Mute'}</button>
            <button className="danger-button" type="button" onClick={end}><PhoneOff size={16} />Leave</button>
          </section>
        )}
        <audio ref={speaker} autoPlay playsInline />
      </div>
    </main>
  )
}
