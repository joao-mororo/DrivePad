/**
 * The address that opens the app on a given note: `/#note=<id>`. After the `#` it never
 * leaves the browser, and the page is the same one that is cached for offline use. The ID
 * is the one of this device's database: the address means nothing on another.
 */
const PARAM = 'note'

export const noteUrl = (id: string) => `/#${new URLSearchParams({ [PARAM]: id })}`

export const linkedNoteId = (hash = window.location.hash): string | null => new URLSearchParams(hash.slice(1)).get(PARAM) || null

/** Another note is open now: reloading must not go back to that one. */
export function clearNoteLink(location: Location = window.location, history: History = window.history) {
  if (linkedNoteId(location.hash)) history.replaceState(history.state, '', `${location.pathname}${location.search}`)
}

/** In a new tab, with no access to this one. Only in answer to a click or key, or the browser blocks it. */
export function openInNewTab(id: string) {
  window.open(noteUrl(id), '_blank', 'noopener')
}
