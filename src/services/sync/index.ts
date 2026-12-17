import { liveQuery } from 'dexie'
import { db } from '@/database/db'
import { accountService, allowFolderCreation, driveClient } from '@/services/google'
import { accountsRepository } from '@/services/storage/accountsRepository'
import { originLock } from '@/utils/lock'
import { createConflictResolver } from './conflictResolution'
import { createSyncEngine } from './syncEngine'
import { createSyncScheduler } from './syncScheduler'
import { createSyncStore } from './syncStore'

export const syncStore = createSyncStore(db)

export const syncEngine = createSyncEngine({
  drive: driveClient,
  store: syncStore,
  accounts: accountsRepository,
  // One run at a time across every tab of this browser.
  withLock: originLock,
  allowFolderCreation,
})

export const conflictResolver = createConflictResolver(db)

export const syncScheduler = createSyncScheduler({
  engine: syncEngine,
  account: accountService,
  isVisible: () => document.visibilityState === 'visible',
  isOnline: () => navigator.onLine,
})

/**
 * Starts background sync. Returns a function that stops it. Local changes are
 * detected through the queue: a new or reset item (retryCount 0) means a new
 * change to send.
 */
export function startSync(): () => void {
  syncScheduler.start()

  const onWake = () => syncScheduler.notifyWake()
  const onVisibility = () => {
    if (document.visibilityState === 'visible') onWake()
  }
  window.addEventListener('online', onWake)
  document.addEventListener('visibilitychange', onVisibility)

  let seen: Set<string> | null = null
  const subscription = liveQuery(() => db.syncQueue.toArray()).subscribe({
    next(items) {
      const fresh = new Set(
        items.filter((i) => i.status === 'pending' && i.retryCount === 0).map((i) => `${i.noteId}:${i.nextAttemptAt}`),
      )
      const changed = seen !== null && [...fresh].some((key) => !seen!.has(key))
      seen = fresh
      if (changed) syncScheduler.notifyLocalChange()
    },
    error: (error) => console.error('Sync queue observer failed', error),
  })

  return () => {
    subscription.unsubscribe()
    window.removeEventListener('online', onWake)
    document.removeEventListener('visibilitychange', onVisibility)
    syncScheduler.stop()
  }
}
