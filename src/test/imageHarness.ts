import { validateImage } from '@/features/assets/validateImage'
import { AssetRunCancelled, createAssetSyncEngine, type AssetRunOptions } from '@/services/assets/assetSyncEngine'
import { createAssetSyncStore } from '@/services/assets/assetSyncStore'
import { createAssetsRepository } from '@/services/storage/assetsRepository'
import type { DriveUser } from '@/types/google'
import { createMemoryLock, type WithLock } from '@/utils/lock'
import { tokenFor, type FakeDrive } from './fakeDrive'
import { png, pngChunk, pngHeader, pngOf } from './images'
import { createDevice, type Device } from './syncHarness'

/** A valid PNG of about `bytes` bytes (the size is in a text chunk, which is allowed and not drawn). */
export const bigPng = (bytes: number, shade = 0) => pngOf(pngHeader(3, 2), pngChunk('tEXt', new Uint8Array(bytes).fill(65 + (shade % 26))), png(3, 2, shade).subarray(33))

/**
 * Adds the sync of images to a simulated device. `withLock`: share one between two "tabs" of the same
 * device (same database), as Web Locks do.
 */
export function withImages(device: Device, drive: FakeDrive, { withLock = createMemoryLock() }: { withLock?: WithLock } = {}) {
  let clock = Date.UTC(2026, 5, 1)
  const now = () => (clock += 1000)
  const assets = createAssetsRepository(device.db, now)
  const assetStore = createAssetSyncStore(device.db, now, () => 0.5)
  let storage: { quota?: number; usage?: number } | undefined
  const clients = new Map<string, ReturnType<FakeDrive['client']>>()
  const engine = createAssetSyncEngine({
    // As in the app: no request leaves once another account is the one signed in.
    driveFor(accountId) {
      if (!clients.has(accountId)) {
        clients.set(
          accountId,
          drive.client(async () => {
            const token = await device.auth.getAccessToken()
            if (token !== tokenFor(drive.users.get(accountId)!)) throw new AssetRunCancelled()
            return token
          }),
        )
      }
      return clients.get(accountId)!
    },
    store: assetStore,
    assets,
    accounts: device.accounts,
    withLock,
    storageEstimate: async () => storage,
  })

  return Object.assign(device, {
    assets,
    assetStore,
    imageEngine: engine,
    /** Moves this device's clock of images forward (backoff, audit, unseen folders). */
    advance(ms: number) {
      clock += ms
    },
    /** What `navigator.storage.estimate()` answers here. */
    setStorage(estimate: { quota?: number; usage?: number } | undefined) {
      storage = estimate
    },
    syncImages(options: AssetRunOptions = {}) {
      const accountId = device.accountId
      if (!accountId) throw new Error('device has no account')
      return engine.run(accountId, { shouldContinue: () => device.accountId === accountId, ...options })
    },
    /** An image stored on this device. */
    async addImage(data: Uint8Array<ArrayBuffer> = png()) {
      return assets.create(await validateImage(new Blob([data])))
    },
    /** A Markdown note of the signed-in account showing these images. */
    noteWith(...ids: string[]) {
      return device.notes.create({ format: 'markdown', content: ids.map((id) => `![](drivepad-asset:${id})`).join('\n'), accountId: device.accountId })
    },
    record: (assetId: string, accountId = device.accountId!) => assetStore.get(accountId, assetId),
    /** Lets every image waiting for a retry be tried now. */
    async expireImageBackoff() {
      await device.db.assetFiles.toCollection().modify({ nextAttemptAt: 0, checkedAt: 0 })
    },
  })
}

export async function createImageDevice(drive: FakeDrive, user: DriveUser | null, options: { withLock?: WithLock } = {}) {
  return withImages(await createDevice(drive, user), drive, options)
}

export type ImageDevice = Awaited<ReturnType<typeof createImageDevice>>
