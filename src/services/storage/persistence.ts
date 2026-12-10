export type PersistenceState = 'persisted' | 'best-effort' | 'unsupported'

/**
 * Asks the browser to keep our IndexedDB data under storage pressure
 * (see docs/ARCHITECTURE.md, R5). Safe to call repeatedly.
 */
export async function requestPersistentStorage(): Promise<PersistenceState> {
  if (!navigator.storage?.persist) return 'unsupported'
  try {
    if (await navigator.storage.persisted()) return 'persisted'
    return (await navigator.storage.persist()) ? 'persisted' : 'best-effort'
  } catch {
    return 'best-effort'
  }
}
