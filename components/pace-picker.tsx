'use client'

import { PACES, savePace } from '@/lib/pace'

/** How fast the cloned voice talks. One choice serves clips and calls. */
export function PacePicker({ pace, onChange }: { pace: number; onChange: (pace: number) => void }) {
  return (
    <div className="pace" role="radiogroup" aria-label="Speaking speed">
      <b>Speed</b>
      <div className="app-tabs">
        {PACES.map(({ value, name }) => (
          <button key={value} type="button" role="radio" aria-checked={value === pace} onClick={() => { savePace(value); onChange(value) }}>{name}</button>
        ))}
      </div>
    </div>
  )
}
