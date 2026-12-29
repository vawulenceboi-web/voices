/** Splits a reply so the first few words can play while the rest is still being made. */
export function pieces(text: string) {
  const out: string[] = []
  let rest = text.replace(/\s+/g, ' ').trim()
  while (rest) {
    const [least, most] = out.length ? [60, 180] : [18, 90]
    if (rest.length <= most && (out.length || !/[.!?,;:]\s/.test(rest.slice(least)))) { out.push(rest); break }
    const window = rest.slice(0, most)
    const ends = [...window.matchAll(/[.!?,;:](?=\s)/g)].map(match => match.index + 1).filter(end => end >= least)
    const cut = ends[0] || window.lastIndexOf(' ') || most
    out.push(rest.slice(0, cut > 0 ? cut : most).trim())
    rest = rest.slice(cut > 0 ? cut : most).trim()
  }
  return out
}
