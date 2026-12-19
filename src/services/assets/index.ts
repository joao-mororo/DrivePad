import { liveQuery } from 'dexie'
import { db } from '@/database/db'
import { assetImages } from '@/features/assets/assetImages'
import { accountService, googleAuth } from '@/services/google'
import { createDriveClient } from '@/services/google/driveClient'
import { AuthRequiredError } from '@/services/google/driveErrors'
import { accountsRepository } from '@/services/storage/accountsRepository'
import { assetsRepository } from '@/services/storage/assetsRepository'
import { withDefaults } from '@/services/storage/settingsRepository'
import { syncScheduler } from '@/services/sync'
import { originLock } from '@/utils/lock'
import { createAssetScheduler } from './assetScheduler'
import { AssetRunCancelled, createAssetSyncEngine, type AssetDrive } from './assetSyncEngine'
import { createAssetSyncStore } from './assetSyncStore'
import { backgroundDownloadsAllowed, type ConnectionInfo } from './networkPolicy'

export const assetSyncStore = createAssetSyncStore(db)

const connectedAccountId = () => {
  const state = accountService.getState()
  return state.status === 'connected' ? state.account.accountId : null
}

const clients = new Map<string, AssetDrive>()

/**
 * A Drive client for one account's images. The token is checked against the connected account right before
 * each request: once another account is connected, nothing more is sent, so a run that is being stopped cannot
 * write in the new account's Drive.
 */
function driveFor(accountId: string): AssetDrive {
  let client = clients.get(accountId)
  if (!client) {
    client = createDriveClient({
      async getAccessToken() {
        if (!googleAuth) throw new AuthRequiredError()
        const token = await googleAuth.getAccessToken()
        if (connectedAccountId() !== accountId) throw new AssetRunCancelled()
        return token
      },
      onTokenRejected: (token, kind, info) =>
        googleAuth ? googleAuth.reportRejected(token, kind, info) : { stale: false, cause: kind === 'scope' ? 'scope' : 'rejected' },
    })
    clients.set(accountId, client)
  }
  return client
}

export const assetSyncEngine = createAssetSyncEngine({
  driveFor,
  store: assetSyncStore,
  assets: assetsRepository,
  accounts: accountsRepository,
  // One run at a time across every tab, and never the lock of notes.
  withLock: originLock,
  storageEstimate: async () => (typeof navigator !== 'undefined' && navigator.storage?.estimate ? navigator.storage.estimate() : undefined),
})

let allowedOnMobileData = false
const connection = () => (navigator as Navigator & { connection?: ConnectionInfo & EventTarget }).connection

const channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('drivepad:assets') : null

export const assetScheduler = createAssetScheduler({
  engine: assetSyncEngine,
  account: accountService,
  isOnline: () => navigator.onLine !== false,
  backgroundAllowed: () =>
    backgroundDownloadsAllowed({
      allowedOnMobileData,
      connection: connection(),
      touchFirst: typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches,
    }),
  wanted: () => assetImages.unavailable(),
  onStored(ids) {
    // Shown here, and in the other tabs (the download may have happened in any of them).
    for (const id of ids) assetImages.refresh(id)
    channel?.postMessage({ stored: ids })
  },
})

/** Starts the sync of images. Returns a function that stops it. Never holds up the sync of notes. */
export function startAssetSync(): () => void {
  assetScheduler.start()

  // After each sync of notes: the notes that show images arrive (or leave) first.
  let wasRunning = syncScheduler.getState().running
  const stopFollowingNotes = syncScheduler.subscribe(() => {
    const { running, lastResult } = syncScheduler.getState()
    if (wasRunning && !running && lastResult) assetScheduler.notesFinished(lastResult)
    wasRunning = running
  })

  const stopWanting = assetImages.onUnavailable(() => assetScheduler.want())
  const onMessage = (event: MessageEvent<{ stored?: string[] }>) => {
    for (const id of event.data?.stored ?? []) assetImages.refresh(id)
  }
  channel?.addEventListener('message', onMessage)

  const preferences = liveQuery(async () => withDefaults(await db.settings.get('app')).preferences.imageDownloadsOnMobileData).subscribe({
    next(allowed) {
      const changed = allowed && !allowedOnMobileData
      allowedOnMobileData = allowed
      if (changed) void assetScheduler.runNow()
    },
    error: (error) => console.error('Settings observer failed', error),
  })

  const onWake = () => void assetScheduler.runNow()
  window.addEventListener('online', onWake)
  connection()?.addEventListener?.('change', onWake)

  return () => {
    stopFollowingNotes()
    stopWanting()
    channel?.removeEventListener('message', onMessage)
    preferences.unsubscribe()
    window.removeEventListener('online', onWake)
    connection()?.removeEventListener?.('change', onWake)
    assetScheduler.stop()
  }
}
