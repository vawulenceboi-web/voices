const words = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}\s]+/gu, '').split(/\s+/).filter(Boolean)

/** How many words appear in both, in the same order. */
function common(a: string[], b: string[]) {
  let row = new Array(b.length + 1).fill(0)
  for (const word of a) {
    const next = [0]
    b.forEach((other, index) => next.push(word === other ? row[index] + 1 : Math.max(row[index + 1], next[index])))
    row = next
  }
  return row[b.length]
}

/**
 * Whether a line is only a microphone picking up what a speaker just played.
 * People do repeat a few words of each other, so short lines count only if `strict`.
 */
export function isEcho(text: string, played: string[], strict = false) {
  const mine = words(text)
  if (mine.length < (strict ? 1 : 4)) return false
  return played.some(other => {
    const theirs = words(other)
    if (mine.length < 3) return mine.join(' ') === theirs.join(' ')
    return common(mine, theirs) / mine.length >= (strict ? 0.75 : 0.85)
  })
}
