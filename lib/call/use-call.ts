'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { Call, openMicrophone, type CallState } from './connection'

type Hooks = {
  /** Chooses what the other side hears. Without it, that is the microphone. */
  outgoing?: (microphone: MediaStreamTrack) => MediaStreamTrack | Promise<MediaStreamTrack>
  onRemote?: (stream: MediaStream) => void
  onEnd?: () => void
}

/** Page state for one side of a call. */
export function useCall(role: 'host' | 'guest', hooks: Hooks = {}) {
  const latest = useRef(hooks)
  latest.current = hooks
  const [state, setState] = useState<CallState | 'idle'>('idle')
  const [muted, setMuted] = useState(false)
  const [error, setError] = useState('')
  const call = useRef<Call | null>(null)
  const microphone = useRef<MediaStreamTrack | null>(null)
  const speaker = useRef<HTMLAudioElement>(null)

  const stop = useCallback(() => {
    microphone.current?.stop()
    microphone.current = null
    if (speaker.current) speaker.current.srcObject = null
    latest.current.onEnd?.()
  }, [])

  const start = useCallback(async (token: string) => {
    setError('')
    setMuted(false)
    setState('connecting')
    // Starting playback inside the tap lets iPhones play the call later.
    void speaker.current?.play().catch(() => undefined)
    let track: MediaStreamTrack
    try {
      microphone.current = await openMicrophone()
      track = await latest.current.outgoing?.(microphone.current) ?? microphone.current
    } catch (cause) {
      stop()
      setState('idle')
      setError(cause instanceof Error ? cause.message : String(cause))
      return
    }
    call.current = new Call(role, token, track, {
      onState: next => { setState(next); if (next === 'ended') stop() },
      onError: setError,
      onRemote: stream => {
        latest.current.onRemote?.(stream)
        if (!speaker.current) return
        speaker.current.srcObject = stream
        void speaker.current.play().catch(() => setError('Tap the page once to hear the call.'))
      },
    })
  }, [role, stop])

  const toggleMute = useCallback(() => {
    if (!microphone.current) return
    microphone.current.enabled = !microphone.current.enabled
    setMuted(!microphone.current.enabled)
  }, [])

  const end = useCallback(() => call.current?.end(), [])

  useEffect(() => {
    const resume = () => { if (speaker.current?.srcObject && speaker.current.paused) void speaker.current.play().then(() => setError('')).catch(() => undefined) }
    const leave = () => call.current?.end()
    document.addEventListener('click', resume)
    return () => { document.removeEventListener('click', resume); leave() }
  }, [])

  return { state, muted, error, start, end, toggleMute, speaker }
}

export const STATE_TEXT: Record<CallState | 'idle', string> = {
  idle: '',
  connecting: 'Connecting…',
  waiting: 'Waiting for the other person…',
  live: 'Connected',
  reconnecting: 'Connection lost. Reconnecting…',
  ended: 'Call ended',
}
