'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ClipPlayer } from './clip-player'
import { Call, openMicrophone, type CallState } from './connection'
import type { Voice } from './outgoing'

type Hooks = {
  /** The call opens when this is done, so it can wait for a voice to be ready. */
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
  const ready = useRef(true)
  const attempt = useRef(0)
  const [heard, setHeard] = useState<'not yet' | 'yes' | 'paused'>('not yet')
  const heardNow = useRef(heard)
  heardNow.current = heard
  const mutedNow = useRef(false)
  const deaf = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  /** A locked screen pauses the page and drops the call. */
  const stayAwake = useCallback(async () => {
    if (document.hidden || (awake.current && !awake.current.released)) return
    const lock = await navigator.wakeLock?.request('screen').catch(() => undefined)
    if (!lock) return
    if (microphone.current) awake.current = lock
    else void lock.release()
  }, [])

  const stop = useCallback(() => {
    clearTimeout(deaf.current)
    deaf.current = undefined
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
    mutedNow.current = false
    setState(role === 'host' ? 'preparing' : 'connecting')
    setHeard('not yet')
    call.current = null
    const mine = ++attempt.current
    // Starting playback inside the tap lets iPhones play the call later.
    void speaker.current?.play().catch(() => undefined)
    clips.current?.close()
    clips.current = role === 'guest' ? new ClipPlayer() : null
    held.current = false
    ready.current = true
    try {
      microphone.current = await openMicrophone()
      if (mine !== attempt.current) return stop()
      // Nobody listens to the candidate before they can hear an answer.
      if (role === 'guest') microphone.current.enabled = false
      void stayAwake()
      await latest.current.onMicrophone?.(microphone.current)
      if (mine !== attempt.current) return
    } catch (cause) {
      if (mine !== attempt.current) return
      stop()
      setState('idle')
      setError(cause instanceof Error ? cause.message : String(cause))
      return
    }
    call.current = new Call(role, token, held.current ? null : microphone.current, {
      onClip: (samples, rate) => {
        const player = clips.current
        const listen = () => {
          deaf.current = undefined
          if (microphone.current && !mutedNow.current) microphone.current.enabled = true
        }
        if (!samples) {
          player?.stop()
          if (deaf.current) { clearTimeout(deaf.current); listen() }
          return
        }
        player?.play(samples, rate)
        // In one room, this microphone would send the clone straight back.
        if (player && microphone.current && call.current?.near) {
          microphone.current.enabled = false
          clearTimeout(deaf.current)
          deaf.current = setTimeout(listen, player.left * 1000 + 300)
        }
        setTimeout(() => {
          if (!player || player !== clips.current) return
          if (player.state !== 'running') setError('Tap the page once to hear the call.')
          if (player.count === 1) call.current?.logSound()
        }, 1000)
      },
      onReady: on => {
        if (on && microphone.current && !mutedNow.current && !deaf.current) microphone.current.enabled = true
        setHeard(old => on ? 'yes' : old === 'not yet' ? old : 'paused')
      },
      onState: next => { setState(next); if (next === 'ended') stop() },
      onError: setError,
      playing: () => (playing.current === 'element' && speaker.current?.paused ? 'paused' : playing.current) + (clips.current ? `+clips${clips.current.count}+${clips.current.state}` : ''),
      onRemote: stream => {
        latest.current.onRemote?.(stream)
        if (playing.current === 'mixer') latest.current.mix?.(stream)
        if (!speaker.current) return
        if (playing.current !== 'mixer') playing.current = 'element'
        speaker.current.srcObject = stream
        void speaker.current.play().catch(() => setError('Tap the page once to hear the call.'))
      },
    }, ready.current)
  }, [role, stop, stayAwake])

  const toggleMute = useCallback(() => {
    if (!microphone.current) return
    mutedNow.current = !mutedNow.current
    setMuted(mutedNow.current)
    microphone.current.enabled = !mutedNow.current && !deaf.current && (role === 'host' || heardNow.current !== 'not yet')
  }, [role])

  /** How the cloned voice reaches the other side. */
  const voice = useMemo<Voice>(() => ({
    play: async (samples, rate) => { await call.current?.playThere(samples, rate) },
    stop: () => call.current?.stopThere(),
    hold: on => {
      held.current = on
      void call.current?.setOutgoing(on ? null : microphone.current)
    },
    ready: on => {
      ready.current = on
      call.current?.setReady(on)
    },
    times: times => call.current?.logTimes(times),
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

  const end = useCallback(() => {
    if (call.current) return call.current.end()
    // Still getting ready: nobody has joined, so there is nothing to hang up.
    attempt.current++
    stop()
    setState('idle')
  }, [stop])

  useEffect(() => {
    const resume = () => { if (speaker.current?.srcObject && speaker.current.paused) void speaker.current.play().then(() => setError('')).catch(() => undefined) }
    const back = () => { if (microphone.current) void stayAwake() }
    document.addEventListener('visibilitychange', back)
    const leave = () => call.current?.end()
    document.addEventListener('click', resume)
    return () => { document.removeEventListener('click', resume); document.removeEventListener('visibilitychange', back); leave() }
  }, [stayAwake])

  return { state, heard, muted, error, start, end, toggleMute, voice, switchSound, speaker }
}

export const STATE_TEXT: Record<CallState | 'idle', string> = {
  idle: '',
  preparing: 'Getting ready…',
  connecting: 'Connecting…',
  waiting: 'Waiting for the other person…',
  live: 'Connected',
  reconnecting: 'Connection lost. Reconnecting…',
  ended: 'Call ended',
}
