export const isMac =
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent)

/** Label for the primary modifier: "Ctrl" or "⌘". */
export const MOD = isMac ? '⌘' : 'Ctrl'

export function shortcut(...keys: string[]): string {
  return keys.map((k) => (k === 'Mod' ? MOD : k)).join(isMac ? '' : '+')
}
