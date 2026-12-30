// Turns a résumé or job post into text on this device. The file itself is never sent.
const MAX_BYTES = 15 * 1024 * 1024
export const MAX_CHARACTERS = 15_000
export const DOCUMENT_TYPES = '.pdf,.docx,.txt,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain'

async function readPdf(data: Uint8Array) {
  const pdf = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const worker = new Worker(new URL('pdfjs-dist/legacy/build/pdf.worker.min.mjs', import.meta.url), { type: 'module' })
  pdf.GlobalWorkerOptions.workerPort = worker
  const task = pdf.getDocument({ data })
  try {
    const file = await task.promise
    let text = ''
    for (let number = 1; number <= file.numPages && text.length < MAX_CHARACTERS; number++) {
      const { items } = await (await file.getPage(number)).getTextContent()
      for (const item of items) if ('str' in item) text += item.str + (item.hasEOL ? '\n' : '')
      text += '\n\n'
    }
    return text
  } catch (error) {
    if ((error as Error)?.name === 'PasswordException') throw new Error('That PDF is locked with a password. Ask for one without it.')
    throw error
  } finally {
    await task.destroy().catch(() => undefined)
    worker.terminate()
  }
}

async function readWord(data: Uint8Array) {
  const { unzipSync, strFromU8 } = await import('fflate')
  // Names and contact details are often in the page header.
  const files = unzipSync(data, { filter: file => /^word\/(document|header\d*)\.xml$/.test(file.name) && file.originalSize < MAX_BYTES })
  if (!files['word/document.xml']) throw new Error('Not a Word file')
  const read = (node: Node): string => {
    const name = node.nodeName
    if (name === 'w:t') return node.textContent || ''
    if (name === 'w:tab') return '\t'
    if (name === 'w:br') return '\n'
    // Word stores text boxes twice, the second time for old versions.
    if (name === 'mc:Fallback') return ''
    return [...node.childNodes].map(read).join('') + (name === 'w:p' ? '\n' : '')
  }
  return Object.keys(files).sort((a, b) => Number(b.includes('header')) - Number(a.includes('header')))
    .map(name => read(new DOMParser().parseFromString(strFromU8(files[name]), 'application/xml'))).join('\n')
}

export async function readDocument(file: File) {
  if (file.size > MAX_BYTES) throw new Error('That file is over 15 MB. Ask for a smaller one.')
  const data = new Uint8Array(await file.arrayBuffer())
  const starts = (...bytes: number[]) => bytes.every((byte, index) => data[index] === byte)
  let text: string
  try {
    // Phones often lose the file type, so the first bytes decide.
    if (starts(0x25, 0x50, 0x44, 0x46)) text = await readPdf(data)
    else if (starts(0x50, 0x4b)) text = await readWord(data)
    else if (/\.txt$/i.test(file.name) || file.type === 'text/plain') text = new TextDecoder().decode(data)
    else throw new Error('type')
  } catch (error) {
    if (error instanceof Error && error.message.includes('password')) throw error
    throw new Error('That file could not be read. Use a PDF or a Word file ending in .docx.')
  }
  text = text.replace(/\r/g, '').replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  if ((text.match(/\p{L}/gu) || []).length < 20) throw new Error('No text was found. It looks like a photo or a scan. Ask for the original PDF or Word file, or paste the text.')
  return text.slice(0, MAX_CHARACTERS)
}
