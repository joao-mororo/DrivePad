/**
 * Makes sure applying an app update (which reloads the page) can never lose
 * text: pending typing is written to IndexedDB first, and a running sync gets
 * a moment to finish. The sync queue lives in IndexedDB and survives the
 * reload anyway (an interrupted item is resumed on the next start).
 */
export interface UpdateGuardDeps {
  /** Writes pending editor changes; rejects if the browser refuses the write. */
  flush(): Promise<void>
  /** True while typing is not yet stored (or the last save failed). */
  hasUnsavedChanges(): boolean
  isSyncing(): boolean
  /** Resolves on the next sync state change. */
  waitForSyncChange(): Promise<void>
  /** How long to wait for a running sync before reloading anyway. */
  syncWaitMs?: number
}

export type PrepareResult = { ok: true } | { ok: false; reason: 'unsaved' }

export async function prepareForReload({
  flush,
  hasUnsavedChanges,
  isSyncing,
  waitForSyncChange,
  syncWaitMs = 5_000,
}: UpdateGuardDeps): Promise<PrepareResult> {
  try {
    await flush()
  } catch (error) {
    console.error('Could not save before updating', error)
  }
  if (hasUnsavedChanges()) return { ok: false, reason: 'unsaved' }

  const deadline = Date.now() + syncWaitMs
  while (isSyncing() && Date.now() < deadline) {
    await Promise.race([waitForSyncChange(), sleep(Math.max(0, deadline - Date.now()))])
  }
  // Typing may have happened while waiting.
  try {
    await flush()
  } catch (error) {
    console.error('Could not save before updating', error)
  }
  return hasUnsavedChanges() ? { ok: false, reason: 'unsaved' } : { ok: true }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
