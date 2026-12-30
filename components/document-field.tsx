'use client'

import { useRef, useState } from 'react'
import { FileText, Loader2, Upload, X } from 'lucide-react'
import { DOCUMENT_TYPES, MAX_CHARACTERS, readDocument } from '@/lib/read-document'

/** A text box that can be filled from a PDF or Word file. */
export function DocumentField({ label, hint, note, value, onChange }: { label: string; hint: string; note?: string; value: string; onChange: (value: string) => void }) {
  const [state, setState] = useState<{ name?: string; busy?: boolean; error?: string }>({})
  const input = useRef<HTMLInputElement>(null)

  const read = async (file?: File) => {
    if (!file) return
    setState({ name: file.name, busy: true })
    try {
      onChange(await readDocument(file))
      setState({ name: file.name })
    } catch (error) {
      setState({ error: error instanceof Error ? error.message : String(error) })
    }
  }

  return (
    <div className="call-field" role="group" aria-label={label}>
      {label}
      <input ref={input} className="sr-only" type="file" accept={DOCUMENT_TYPES} aria-label={`${label} file`} onChange={event => { void read(event.target.files?.[0]); event.target.value = '' }} />
      <button className="secondary-button" type="button" disabled={state.busy} onClick={() => input.current?.click()}>
        {state.busy ? <Loader2 className="spin" size={16} /> : <Upload size={16} />}{state.busy ? 'Reading…' : 'Upload PDF or Word file'}
      </button>
      {state.name && !state.busy && value && (
        <span className="document-name"><FileText size={16} /><span>{state.name}</span>
          <button type="button" aria-label={`Remove ${state.name}`} onClick={() => { onChange(''); setState({}) }}><X size={16} /></button>
        </span>
      )}
      {state.error && <p className="phone-error" role="alert">{state.error}</p>}
      <textarea className="text-editor" aria-label={label} rows={4} maxLength={MAX_CHARACTERS} placeholder={hint} value={value} onChange={event => onChange(event.target.value)} />
      {note && <span className="phone-note">{note}</span>}
    </div>
  )
}
