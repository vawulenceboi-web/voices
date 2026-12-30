'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ClipPlayer } from './clip-player'
import { Call, openMicrophone, type CallState } from './connection'
import type { Voice } from './outgoing'

type Hooks = {
  onMicrophone?: (microphone: MediaStreamTrack) => void | Promise<void>
  onRemote?: (stream: MediaStream) => void
  /** Plays the call another way, or stops doing so. */
  mix?: (stream?: MediaStream) => void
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
  const awake = useRef<WakeLockSentinel | null>(null)
  const playing = useRef('nothing')
  const clips = useRef<ClipPlayer | null>(null)
  const held = useRef(false)

  /** A locked screen pauses the page and drops the call. */
  const stayAwake = useCallback(async () => {
    if (document.hidden || (awake.current && !awake.current.released)) return
    const lock = await navigator.wakeLock?.request('screen').catch(() => undefined)
    if (!lock) return
    if (microphone.current) awake.current = lock
    else void lock.release()
  }, [])

  const stop = useCallback(() => {
    void awake.current?.release()
    awake.current = null
    microphone.current?.stop()
    microphone.current = null
    if (speaker.current) { speaker.current.srcObject = null; speaker.current.muted = false }
    playing.current = 'nothing'
    clips.current?.close()
    clips.current = null
    latest.current.onEnd?.()
  }, [])

  const start = useCallback(async (token: string) => {
    setError('')
    setMuted(false)
    setState('connecting')
    // Starting playback inside the tap lets iPhones play the call later.
    void speaker.current?.play().catch(() => undefined)
    clips.current?.close()
    clips.current = role === 'guest' ? new ClipPlayer() : null
    held.current = false
    try {
      microphone.current = await openMicrophone()
      await latest.current.onMicrophone?.(microphone.current)
    } catch (cause) {
      stop()
      setState('idle')
      setError(cause instanceof Error ? cause.message : String(cause))
      return
    }
    void stayAwake()
    call.current = new Call(role, token, held.current ? null : microphone.current, {
      onClip: (samples, rate) => samples ? clips.current?.play(samples, rate) : clips.current?.stop(),
      onState: next => { setState(next); if (next === 'ended') stop() },
      onError: setError,
      playing: () => playing.current === 'element' && speaker.current?.paused ? 'paused' : playing.current,
      onRemote: stream => {
        latest.current.onRemote?.(stream)
        if (playing.current === 'mixer') latest.current.mix?.(stream)
        if (!speaker.current) return
        if (playing.current !== 'mixer') playing.current = 'element'
        speaker.current.srcObject = stream
        void speaker.current.play().catch(() => setError('Tap the page once to hear the call.'))
      },
    })
  }, [role, stop, stayAwake])

  const toggleMute = useCallback(() => {
    if (!microphone.current) return
    microphone.current.enabled = !microphone.current.enabled
    setMuted(!microphone.current.enabled)
  }, [])

  /** How the cloned voice reaches the other side. */
  const voice = useMemo<Voice>(() => ({
    play: async (samples, rate) => { await call.current?.playThere(samples, rate) },
    stop: () => call.current?.stopThere(),
    hold: on => {
      held.current = on
      void call.current?.setOutgoing(on ? null : microphone.current)
    },
  }), [])

  /** A spare way to play the call, for phones that stay silent. */
  const switchSound = useCallback(() => {
    const stream = speaker.current?.srcObject as MediaStream | null
    if (!speaker.current || !stream) return
    const mixer = playing.current !== 'mixer'
    playing.current = mixer ? 'mixer' : 'element'
    speaker.current.muted = mixer
    latest.current.mix?.(mixer ? stream : undefined)
    if (!mixer) void speaker.current.play().catch(() => undefined)
    call.current?.logSound()
  }, [])

  const end = useCallback(() => call.current?.end(), [])

  useEffect(() => {
    const resume = () => { if (speaker.current?.srcObject && speaker.current.paused) void speaker.current.play().then(() => setError('')).catch(() => undefined) }
    const back = () => { if (microphone.current) void stayAwake() }
    document.addEventListener('visibilitychange', back)
    const leave = () => call.current?.end()
    document.addEventListener('click', resume)
    return () => { document.removeEventListener('click', resume); document.removeEventListener('visibilitychange', back); leave() }
  }, [stayAwake])

  return { state, muted, error, start, end, toggleMute, voice, switchSound, speaker }
}

export const STATE_TEXT: Record<CallState | 'idle', string> = {
  idle: '',
  connecting: 'Connecting…',
  waiting: 'Waiting for the other person…',
  live: 'Connected',
  reconnecting: 'Connection lost. Reconnecting…',
  ended: 'Call ended',
}
