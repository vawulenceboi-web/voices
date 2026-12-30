'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { SAMPLE_RATE } from '../phone-voice'
import { Ears } from './ears'
import { isEcho } from './echo'
import { Engine } from './engine'
import { Outgoing, SpeechError, type Prepared, type Voice, type VoiceState } from './outgoing'
import { suggest, type Brief, type Turn } from './service'

export type Line = Turn & { id: string; live?: boolean; cloned?: boolean }
export type CloneState = 'off' | 'warming' | 'ready' | 'failed'

const STAY_MS = 60_000
const RETRIES = 3
// A forgotten call must not keep the GPU on.
const QUIET_MS = 10 * 60_000
// A quick "mm-hm" should not cut a reply off; real talking should.
const INTERRUPT_WORDS = 3
// How long after it was played a speaker can still be heard as someone talking.
const ECHO_MS = 4000
/** Everything on the recruiter's page around the call: transcript, suggestions and cloned voice. */
export function useAssistant() {
  const [lines, setLines] = useState<Line[]>([])
  const [ideas, setIdeas] = useState<string[]>([])
  const [thinking, setThinking] = useState(false)
  const [voiceState, setVoiceState] = useState<VoiceState>('idle')
  const [clone, setClone] = useState<CloneState>('off')
  const [problem, setProblem] = useState('')
  const transcript = useRef<Line[]>([])
  /** If set, gets the recruiter's words instead of speaking them. */
  const check = useRef<((text: string) => void) | null>(null)
  const live = useRef<{
    context: AudioContext
    token: string
    brief: Brief
    outgoing: Outgoing
    engine?: Engine
    closing: AbortController
    mine?: Ears
    theirs?: Ears
    speaker?: MediaStreamAudioSourceNode
    staying?: ReturnType<typeof setInterval>
    connected?: boolean
    lastSpeech: number
    /** The recruiter's own talking is spoken in the cloned voice, and never sent as it is. */
    cloned: boolean
    voice: Voice
    ready?: boolean
    /** The recruiter chose to talk before a GPU was ready, with lines made earlier. */
    linesOnly: boolean
    begin?: () => void
    /** Lines waiting for a GPU to make them. */
    waiting: Set<Prepared>
    queued: Set<Prepared>
    turn: Promise<void>
    played: { text: string; until: number }[]
  } | null>(null)
  const asking = useRef<{ stop: AbortController; about: string } | null>(null)

  const update = useCallback((change: (lines: Line[]) => Line[]) => {
    transcript.current = change(transcript.current)
    setLines(transcript.current)
  }, [])

  const ask = useCallback(async (force = false) => {
    const now = live.current
    if (!now) return
    const turns = transcript.current.filter(line => line.text).map(({ who, text }) => ({ who, text }))
    const about = turns.map(turn => turn.text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()).join('|')
    // The final transcript usually matches the one from the pause, already answered.
    if (!force && asking.current?.about === about) return
    asking.current?.stop.abort()
    const mine = asking.current = { stop: new AbortController(), about }
    setThinking(true)
    try {
      let fresh: string[] = []
      // Old replies stay in place until new ones take over, so nothing jumps.
      await suggest(now.token, now.brief, turns, text => { fresh = text; if (asking.current === mine) setIdeas(old => [...text, ...old.slice(text.length)]) }, mine.stop.signal)
      if (asking.current === mine && fresh.length) setIdeas(fresh)
      if (asking.current === mine) setProblem('')
    } catch (error) {
      if (!mine.stop.signal.aborted) setProblem(error instanceof Error ? error.message : String(error))
      if (asking.current === mine) asking.current = null
    } finally {
      if (!asking.current || asking.current === mine) setThinking(false)
    }
  }, [])

  const setReady = useCallback((ready: boolean) => {
    const now = live.current
    if (!now) return
    now.ready = ready
    now.voice.ready(ready || now.linesOnly)
    setClone(ready ? 'ready' : 'warming')
  }, [])

  /** Speaks a line that is already in the transcript. Lines wait for the one before. */
  const speak = useCallback((id: string, text: string, samples?: Float32Array, took = { turn: 0, words: 0 }) => {
    const now = live.current!
    const prepared = samples ? now.outgoing.recorded(text, samples, SAMPLE_RATE) : now.outgoing.prepare(text)
    const asked = performance.now()
    let made = 0
    prepared.made[0]?.then(() => { made = Math.round(performance.now() - asked) }, () => undefined)
    prepared.started = () => now.voice.times({ ...took, voice: made, queue: Math.round(performance.now() - asked) + took.words })
    if (samples) now.queued.add(prepared)
    else now.waiting.add(prepared)
    const echo = { text, until: Infinity }
    now.played.push(echo)
    const settle = (heard: string) => update(all => all.flatMap(line => line.id !== id ? [line] : heard ? [{ ...line, text: heard, live: false }] : []))
    return now.turn = now.turn.then(async () => {
      try {
        // Keep only what was really said, so the next suggestions make sense.
        settle(await now.outgoing.speak(prepared))
      } catch (error) {
        settle(error instanceof SpeechError ? error.heard : '')
        if (now !== live.current) return
        setProblem(error instanceof Error ? error.message : String(error))
        if (samples) return
        // Whatever was said after it would only come later still.
        now.waiting.forEach(other => other.cancel.abort())
        now.engine?.wake()
      } finally {
        now.waiting.delete(prepared)
        now.queued.delete(prepared)
        echo.until = Date.now() + ECHO_MS
      }
    })
  }, [setReady, update])

  const hush = useCallback(() => {
    const now = live.current
    now?.waiting.forEach(prepared => prepared.cancel.abort())
    now?.queued.forEach(prepared => prepared.cancel.abort())
    now?.outgoing.stop()
  }, [])

  const listen = useCallback((who: Turn['who'], stream: MediaStream) => {
    const now = live.current!
    let id = ''
    return new Ears(now.context, stream, now.token, {
      onStart: () => {
        now.lastSpeech = Date.now()
        if (!now.ready) now.engine?.wake()
        const line: Line = { id: crypto.randomUUID(), who, text: '', live: true }
        id = line.id
        update(all => [...all.filter(item => item.text || item.live), line])
      },
      onText: (text, state, took) => {
        // A finished turn may arrive after the next one has begun.
        now.played = now.played.filter(item => item.until > Date.now())
        const mine = who === 'recruiter' && now.cloned
        // Said again, an echo would loop, so the recruiter's side is stricter.
        const echo = text && (isEcho(text, now.played.map(item => item.text), mine)
          // The candidate, heard by an open microphone.
          || (mine && isEcho(text, transcript.current.filter(line => line.who === 'candidate' && line.text).slice(-2).map(line => line.text))))
        if (echo) text = ''
        // Judged by words, because the candidate's microphone may also hear the clone.
        if (who === 'candidate' && now.outgoing.speaking && text.split(/\s+/).length >= INTERRUPT_WORDS) hush()
        const target = state === 'done' ? transcript.current.find(line => line.who === who && line.live && !line.cloned)?.id : id
        update(all => all.flatMap(line => line.id !== target ? [line] : state === 'done' && !text ? [] : [{ ...line, text: text || line.text, live: state !== 'done' }]))
        if (who === 'candidate' && text && state !== 'talking') void ask()
        if (who !== 'recruiter' || !now.cloned || state !== 'done' || !text || !target) return
        // Nobody is there to hear it, so it must not cost anything.
        if (!now.connected) return update(all => all.filter(line => line.id !== target))
        if (now.ready) {
          setProblem('')
          if (check.current) {
            update(all => all.filter(line => line.id !== target))
            return check.current(text)
          }
          update(all => all.map(line => line.id === target ? { ...line, cloned: true, live: true } : line))
          void speak(target, text, undefined, took)
        } else {
          update(all => all.filter(line => line.id !== target))
          setProblem(now.linesOnly ? 'The candidate did not hear that. Until a GPU is ready, they only hear prepared lines.' : 'The candidate did not hear that. Your cloned voice is coming back.')
        }
      },
      onError: setProblem,
      onUnsure: () => setProblem('That was not clear enough, so the candidate did not hear it. Please say it again.'),
    }, who === 'recruiter' && now.cloned)
  }, [ask, hush, speak, update])

  /** Builds the outgoing sound. Must run inside the tap that starts the call. */
  const open = useCallback(async (microphone: MediaStreamTrack, tokens: { host: string; voice: string }, brief: Brief, passcode: string, voice: Uint8Array<ArrayBuffer> | undefined, line: Voice, linesOnly = false) => {
    const context = new AudioContext()
    // Another app or a locked screen can pause the sound; any return restarts it.
    const wake = () => { if (context.state !== 'running' && context.state !== 'closed') void context.resume().catch(() => undefined) }
    wake()
    context.addEventListener('statechange', wake)
    document.addEventListener('visibilitychange', wake)
    document.addEventListener('click', wake)
    await context.audioWorklet.addModule('/call-audio/listener.js')
    const closing = new AbortController()
    closing.signal.addEventListener('abort', () => {
      context.removeEventListener('statechange', wake)
      document.removeEventListener('visibilitychange', wake)
      document.removeEventListener('click', wake)
    })
    let reason = ''
    let failures = 0
    let settle = () => {}
    const engine = voice && new Engine(tokens, voice, passcode, {
      onReady: ready => {
        failures = 0
        setReady(ready)
        if (ready) settle()
      },
      onError: error => {
        reason = error.message
        if (++failures > RETRIES) { setReady(false); setClone('failed'); settle() }
      },
    }) || undefined
    const outgoing = new Outgoing(context, line, (text, signal) => engine ? engine.make(text, signal) : Promise.reject(new Error('No cloned voice.')), setVoiceState)
    transcript.current = []
    setLines([])
    setIdeas([])
    setProblem('')
    const now = live.current = { context, token: tokens.host, brief, outgoing, engine, closing, lastSpeech: Date.now(), cloned: Boolean(voice), voice: line, linesOnly: Boolean(voice) && linesOnly, waiting: new Set(), queued: new Set(), turn: Promise.resolve(), played: [] } as NonNullable<typeof live.current>
    now.mine = listen('recruiter', new MediaStream([microphone]))
    outgoing.hold(now.cloned)
    if (!voice) return setClone('off')
    now.staying = setInterval(() => {
      if (Date.now() - now.lastSpeech > QUIET_MS) return engine?.rest()
      engine?.stay()
      engine?.wake()
    }, STAY_MS)
    setReady(false)
    // Nobody is on the line yet, so there is nothing to write down.
    now.mine.setPaused(true)
    const begun = new Promise<void>(resolve => { now.begin = resolve })
    const warmed = new Promise<void>(resolve => { settle = resolve })
    engine?.wake()
    if (!now.linesOnly) await Promise.race([warmed, begun])
    if (closing.signal.aborted) throw new DOMException('Stopped', 'AbortError')
    if (!now.ready && !now.linesOnly) throw new Error(`The cloned voice could not start. ${reason}`)
    if (!now.cloned) now.mine.setPaused(false)
    now.lastSpeech = Date.now()
  }, [listen, setReady])

  /** Stops waiting for a GPU. It is still looked for, and talking works once it is there. */
  const begin = useCallback(() => {
    const now = live.current
    if (!now || now.ready || !now.cloned) return
    now.linesOnly = true
    now.voice.ready(true)
    now.begin?.()
  }, [])

  const hear = useCallback((stream: MediaStream) => {
    if (!live.current) return
    live.current.theirs?.close()
    // A copy, so reading it for the transcript cannot disturb the playing one.
    live.current.theirs = listen('candidate', new MediaStream(stream.getTracks().map(track => track.clone())))
  }, [listen])

  /** Plays the call through the mixer instead. It has no echo cancelling on iPhones, so only as a spare. */
  const mix = useCallback((stream?: MediaStream) => {
    const now = live.current
    if (!now) return
    now.speaker?.disconnect()
    now.speaker = stream && now.context.createMediaStreamSource(stream)
    now.speaker?.connect(now.context.destination)
  }, [])

  /** What the recruiter says before anyone is there is not spoken. */
  const connected = useCallback((here: boolean) => {
    const now = live.current
    if (!now) return
    now.connected = here
    if (now.cloned) now.mine?.setPaused(!here)
    now.lastSpeech = Date.now()
  }, [])

  const say = useCallback(async (text: string, samples?: Float32Array) => {
    const now = live.current
    if (!now || !text.trim()) return
    setProblem('')
    // The microphone would pick the clone up from the speaker.
    if (!now.cloned) now.mine?.setPaused(true)
    const id = crypto.randomUUID()
    update(all => [...all, { id, who: 'recruiter', text: text.trim(), cloned: true, live: true }])
    await speak(id, text, samples)
    if (!now.cloned && !now.waiting.size && !now.queued.size) now.mine?.setPaused(false)
  }, [speak, update])

  const close = useCallback(() => {
    const now = live.current
    live.current = null
    asking.current?.stop.abort()
    asking.current = null
    if (!now) return
    now.closing.abort()
    now.waiting.forEach(prepared => prepared.cancel.abort())
    now.queued.forEach(prepared => prepared.cancel.abort())
    now.outgoing.stop()
    clearInterval(now.staying)
    now.engine?.close()
    now.mine?.close()
    now.theirs?.close()
    now.speaker?.disconnect()
    void now.context.close()
    setClone('off')
    setThinking(false)
  }, [])

  useEffect(() => close, [close])

  return { check, lines, ideas, thinking, voiceState, clone, problem, open, begin, hear, mix, connected, say, hush, ask, close }
}
