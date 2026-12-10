/** 1-based line and column of a caret offset, like the Notepad status bar. */
export function caretPosition(text: string, offset: number): { line: number; column: number } {
  const before = text.slice(0, Math.max(0, Math.min(offset, text.length)))
  const lastBreak = before.lastIndexOf('\n')
  let line = 1
  for (let i = before.indexOf('\n'); i !== -1; i = before.indexOf('\n', i + 1)) line++
  return { line, column: offset - lastBreak }
}

/** Notepad-style timestamp for F5: "14:05 09/12/2026". */
export function notepadTimestamp(date: Date, locale = 'pt-BR'): string {
  const time = date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
  const day = date.toLocaleDateString(locale)
  return `${time} ${day}`
}

/** Finds the next/previous occurrence of `query`, wrapping around. Returns -1 if absent. */
export function findOccurrence(
  text: string,
  query: string,
  from: number,
  direction: 'next' | 'previous',
  matchCase: boolean,
): number {
  if (!query) return -1
  const haystack = matchCase ? text : text.toLocaleLowerCase()
  const needle = matchCase ? query : query.toLocaleLowerCase()
  if (direction === 'next') {
    const idx = haystack.indexOf(needle, from)
    return idx !== -1 ? idx : haystack.indexOf(needle)
  }
  const idx = from > 0 ? haystack.lastIndexOf(needle, from - 1) : -1
  return idx !== -1 ? idx : haystack.lastIndexOf(needle)
}
