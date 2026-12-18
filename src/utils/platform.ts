export const isMac =
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent)

/** Label for the primary modifier: "Ctrl" or "⌘". */
export const MOD = isMac ? '⌘' : 'Ctrl'

/** Ctrl+Tab would be the obvious one, but in a tab the browser keeps it and the page never knows (docs/ARCHITECTURE.md, R4). */
export const PREVIOUS_NOTE_KEYS = [isMac ? '⌥' : 'Alt', 'Q'] as const

export function shortcut(...keys: string[]): string {
  return keys.map((k) => (k === 'Mod' ? MOD : k)).join(isMac ? '' : '+')
}
