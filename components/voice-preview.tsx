'use client'

import { useEffect, useRef, useState } from 'react'
import { Loader2, Play, Square } from 'lucide-react'
import { call, decodeClip, previewJobKey, previewKey, RequestError, type SavedVoice, toBase64, wait } from '@/lib/clip-client'
import { loadState, saveState } from '@/lib/phone-store'
import { toWav } from '@/lib/phone-voice'

const SAMPLE = 'Hi, thanks for joining me today. This is how I sound when I read your text out loud.'

const SLOW_MS = 25_000
const SLOW_NOTE = 'Waiting for a free GPU. Waiting costs nothing. You can leave and tap preview again later.'

/** Plays a short sample of a cloned voice. It is made once, then kept on this device. */
export function VoicePreview({ voice, passcode, onError, onNote, wide = false }: { voice: SavedVoice; passcode: string; onError: (message: string) => void; onNote: (message: string) => void; wide?: boolean }) {
  const [state, setState] = useState<'idle' | 'making' | 'playing'>('idle')
  const player = useRef<HTMLAudioElement>(null)
  const url = useRef('')
  const open = useRef(true)

  useEffect(() => {
    open.current = true
    return () => { open.current = false; URL.revokeObjectURL(url.current) }
  }, [])

  const make = async () => {
    const jobKey = previewJobKey(voice.id)
    const start = async () => {
      const { id } = await call('/api/clips', passcode, { text: SAMPLE, voice: await toBase64(toWav(voice.audio)) })
      localStorage.setItem(jobKey, id)
      return id as string
    }
    const left = localStorage.getItem(jobKey)
    let id = left || await start()
    const began = Date.now()
    for (let failures = 0; ;) {
      if (!open.current) throw new Error('Left the page.')
      await wait(1500)
      try {
        const data = await call(`/api/clips/${id}`, passcode)
        failures = 0
        if (data.state === 'done') {
          const sample = await decodeClip(data.audio)
          await saveState(previewKey(voice.id), sample)
          localStorage.removeItem(jobKey)
          return sample
        }
        if (open.current) onNote(data.state === 'speaking' ? 'Making your preview…' : Date.now() - began < SLOW_MS ? 'Starting the voice engine…' : SLOW_NOTE)
        if (data.state === 'failed') throw new RequestError(500, data.detail)
      } catch (error) {
        // Phones drop connections when switching apps, so give it a few tries.
        const status = error instanceof RequestError ? error.status : 0
        if (status === 404 && id === left) {
          id = await start()
          continue
        }
        if (status === 404 || status === 500) localStorage.removeItem(jobKey)
        if ((status && status !== 502) || ++failures > 5) throw error
      }
    }
  }

  const toggle = async () => {
    const audio = player.current!
    if (state === 'playing') return audio.pause()
    onError('')
    if (!url.current) {
      // iPhones only allow sound that a tap started, so start silence now and swap it later.
      const silence = URL.createObjectURL(toWav(new Float32Array(2400)))
      audio.src = silence
      void audio.play().catch(() => undefined).finally(() => URL.revokeObjectURL(silence))
      setState('making')
      try {
        let sample = await loadState<Blob>(previewKey(voice.id))
        if (!sample) sample = await make()
        if (!open.current) return
        url.current = URL.createObjectURL(sample)
      } catch (error) {
        if (!open.current) return
        setState('idle')
        return onError(error instanceof Error ? error.message : String(error))
      } finally {
        if (open.current) onNote('')
      }
    }
    audio.src = url.current
    // If the phone still refuses, the next tap plays it at once.
    await audio.play().then(() => setState('playing')).catch(() => setState('idle'))
  }

  const Icon = state === 'making' ? Loader2 : state === 'playing' ? Square : Play
  const label = state === 'making' ? 'Making a preview…' : state === 'playing' ? 'Stop' : 'Preview voice'
  const over = () => setState(old => old === 'playing' ? 'idle' : old)
  return (
    <>
      <button className={`secondary-button${wide ? '' : ' preview-small'}`} type="button" aria-label={wide ? undefined : `${label}: ${voice.name}`} disabled={state === 'making'} onClick={event => { event.preventDefault(); void toggle() }}>
        <Icon className={state === 'making' ? 'spin' : ''} size={16} />{wide && label}
      </button>
      <audio ref={player} onEnded={over} onPause={over} />
    </>
  )
}
