import { useSyncExternalStore } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '@/database/db'
import { useGoogleAccount } from '@/features/authentication/useGoogleAccount'
import { syncScheduler } from '@/services/sync'
import type { SyncSchedulerState } from '@/services/sync/syncScheduler'
import type { DriveAccount } from '@/types/google'
import type { Note } from '@/types/note'

export function useSyncScheduler(): SyncSchedulerState {
  return useSyncExternalStore(syncScheduler.subscribe, syncScheduler.getState)
}

/**
 * The remembered account (connected, or known but waiting for re-authorization).
 * New notes are linked to it; it is null when no account is connected.
 */
export function useCurrentAccount(): DriveAccount | null {
  const { state } = useGoogleAccount()
  return 'account' in state ? state.account : null
}

export interface AccountSyncSummary {
  /** Notes of the account with changes not yet confirmed by Drive. */
  pending: number
  /** Folders created, renamed, moved or deleted here and not yet in Drive. */
  pendingFolders: number
  /** Notes waiting for a conflict decision (deleted ones included). */
  conflicts: Note[]
}

export function useAccountSyncSummary(accountId: string | null): AccountSyncSummary | undefined {
  return useLiveQuery(async () => {
    if (!accountId) return { pending: 0, pendingFolders: 0, conflicts: [] }
    const notes = await db.notes.where('accountId').equals(accountId).toArray()
    const folders = await db.folders.toArray()
    return {
      pending: notes.filter((n) => n.syncStatus !== 'conflict' && n.localVersion > n.syncedVersion).length,
      pendingFolders: folders.filter((f) => f.accountId === accountId && f.syncStatus === 'pending').length,
      conflicts: notes.filter((n) => n.syncStatus === 'conflict').sort((a, b) => b.updatedAt - a.updatedAt),
    }
  }, [accountId])
}

/** Live copy of the stored account record (reflects the link decision as soon as it is saved). */
export function useStoredAccount(accountId: string | null): DriveAccount | null | undefined {
  return useLiveQuery(async () => (accountId ? ((await db.driveAccounts.get(accountId)) ?? null) : null), [accountId])
}
