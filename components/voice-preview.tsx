'use client'

import { useEffect, useRef, useState } from 'react'
import { Play, Square } from 'lucide-react'
import type { SavedVoice } from '@/lib/clip-client'
import { toWav } from '@/lib/phone-voice'

/** Plays the recording a voice was taken from. It is on this device, so it is instant and free. */
export function VoicePreview({ voice, wide = false }: { voice: SavedVoice; wide?: boolean }) {
  const [playing, setPlaying] = useState(false)
  const player = useRef<HTMLAudioElement>(null)
  const url = useRef('')
  useEffect(() => () => { URL.revokeObjectURL(url.current); url.current = '' }, [])

  const toggle = () => {
    const audio = player.current!
    if (playing) return audio.pause()
    document.querySelectorAll('audio').forEach(other => other.pause())
    if (!url.current) audio.src = url.current = URL.createObjectURL(toWav(voice.audio))
    audio.currentTime = 0
    void audio.play().catch(() => setPlaying(false))
  }

  const Icon = playing ? Square : Play
  const label = playing ? 'Stop' : 'Play voice'
  return (
    <>
      <button className={`secondary-button${wide ? '' : ' preview-small'}`} type="button" aria-label={wide ? undefined : `${label}: ${voice.name}`} onClick={event => { event.preventDefault(); toggle() }}>
        <Icon size={16} />{wide && label}
      </button>
      <audio ref={player} onPlay={() => setPlaying(true)} onEnded={() => setPlaying(false)} onPause={() => setPlaying(false)} />
    </>
  )
}
