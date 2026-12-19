import type { DrivePadDatabase } from '@/database/db'
import { ASSET_SCHEME, findAssetReferences } from '@/features/assets/assetReferences'
import { formatOf } from '@/features/notes/noteRules'
import { backoffDelay } from '@/services/sync/syncStore'
import type { AssetFile, AssetMismatch, AssetsFolderState, AssetSyncProblem } from '@/types/asset'
import type { Note } from '@/types/note'

/** Inconsistencies kept per image: more would only be the same problem over and over. */
const MAX_MISMATCHES = 20
/** Lost image folders still looked in. */
const MAX_LOST_FOLDERS = 10

function referencesIn(note: Note): string[] {
  if (formatOf(note) !== 'markdown') return []
  const ids: string[] = []
  for (const text of [note.deletedAt === null ? note.content : null, note.conflict?.remoteContent]) {
    // In nearly every note there is nothing to look for.
    if (text?.includes(ASSET_SCHEME)) ids.push(...findAssetReferences(text).map((r) => r.assetId))
  }
  return ids
}

/**
 * What the sync of images keeps on this device: one `assetFiles` record per image and account, and where
 * the folder of images is. Never touches notes, nor the queue of notes. Every write names the account it is
 * for: a run for one account cannot write in another's records.
 */
export function createAssetSyncStore(database: DrivePadDatabase, now: () => number = Date.now, random: () => number = Math.random) {
  const update = async (accountId: string, assetId: string, patch: Partial<AssetFile>) => {
    await database.assetFiles.update([accountId, assetId], patch)
  }

  return {
    now,

    /** Uploads cut short by a closed tab. Only called while holding the lock of images: nobody else is sending. */
    async resetInterrupted(accountId: string): Promise<void> {
      await database.assetFiles
        .where('[accountId+assetId]')
        .between([accountId, ''], [accountId, '￿'])
        .filter((r) => r.status === 'uploading')
        .modify({ status: 'pending' })
    },

    /**
     * Images the notes of the account show, and when the most recent of those notes changed: notes not
     * deleted, and both sides of their conflicts (a deleted note in conflict has its other side). Only
     * Markdown notes show images.
     */
    async references(accountId: string): Promise<Map<string, number>> {
      const found = new Map<string, number>()
      const notes = await database.notes.where('accountId').equals(accountId).toArray()
      for (const note of notes) {
        for (const id of referencesIn(note)) found.set(id, Math.max(found.get(id) ?? 0, note.updatedAt))
      }
      return found
    },

    /** A record for each image that has none (new, or lost): there is something to find out about it. */
    async ensureRecords(accountId: string, assetIds: readonly string[]): Promise<number> {
      return database.transaction('rw', database.assetFiles, async () => {
        const existing = await database.assetFiles.bulkGet(assetIds.map((id) => [accountId, id] as [string, string]))
        const missing = assetIds.filter((_, i) => !existing[i])
        await database.assetFiles.bulkAdd(
          missing.map((assetId) => ({
            accountId,
            assetId,
            driveFileId: null,
            reservedDriveId: null,
            status: 'pending' as const,
            retryCount: 0,
            nextAttemptAt: 0,
            lastError: null,
          })),
        )
        return missing.length
      })
    },

    records: (accountId: string): Promise<AssetFile[]> =>
      database.assetFiles.where('[accountId+assetId]').between([accountId, ''], [accountId, '￿']).toArray(),

    get: (accountId: string, assetId: string) => database.assetFiles.get([accountId, assetId]),

    /** Before anything is sent with it: a later attempt uses the same ID, and so never makes a second file. */
    reserve: (accountId: string, assetId: string, reservedDriveId: string | null) => update(accountId, assetId, { reservedDriveId }),

    uploading: (accountId: string, assetId: string) => update(accountId, assetId, { status: 'uploading' }),

    /** Stopped for a reason that is not the image's (cancelled, authorization): nothing counted. */
    release: (accountId: string, assetId: string) =>
      database.assetFiles
        .where('[accountId+assetId]')
        .equals([accountId, assetId])
        .modify((r) => {
          if (r.status === 'uploading') r.status = 'pending'
        }),

    synced: (accountId: string, assetId: string, driveFileId: string) =>
      update(accountId, assetId, {
        status: 'synced',
        driveFileId,
        reservedDriveId: null,
        retryCount: 0,
        nextAttemptAt: 0,
        lastError: null,
        checkedAt: now(),
      }),

    /** Tried again later, waiting longer each time. Returns when. */
    async retryLater(accountId: string, assetId: string, problem: AssetSyncProblem | string, { count = true } = {}): Promise<number> {
      const record = await database.assetFiles.get([accountId, assetId])
      const retryCount = (record?.retryCount ?? 0) + (count ? 1 : 0)
      const nextAttemptAt = now() + backoffDelay(Math.max(1, retryCount), random)
      await update(accountId, assetId, { status: 'pending', retryCount, nextAttemptAt, lastError: problem, checkedAt: now() })
      return nextAttemptAt
    },

    fail: (accountId: string, assetId: string, problem: AssetSyncProblem | string) =>
      update(accountId, assetId, { status: 'failed', lastError: problem, checkedAt: now() }),

    /**
     * Not in Drive. It may only not be there yet (the note came first): looked for again, waiting longer each
     * time. Returns when.
     */
    async missing(accountId: string, assetId: string): Promise<number> {
      const record = await database.assetFiles.get([accountId, assetId])
      const retryCount = (record?.status === 'missing' ? record.retryCount : 0) + 1
      const nextAttemptAt = now() + backoffDelay(retryCount, random)
      await update(accountId, assetId, { status: 'missing', driveFileId: null, lastError: null, retryCount, nextAttemptAt, checkedAt: now() })
      return nextAttemptAt
    },

    /** Drive files are compared again on every run: the same file is recorded once. */
    async addMismatches(accountId: string, assetId: string, found: readonly Omit<AssetMismatch, 'foundAt'>[]): Promise<void> {
      if (found.length === 0) return
      await database.transaction('rw', database.assetFiles, async () => {
        const record = await database.assetFiles.get([accountId, assetId])
        if (!record) return
        const known = new Set((record.mismatches ?? []).map((m) => m.driveFileId))
        const fresh = found.filter((m) => !known.has(m.driveFileId)).map((m) => ({ ...m, foundAt: now() }))
        if (fresh.length === 0) return
        for (const m of fresh) console.warn(`Image ${assetId}: Drive file ${m.driveFileId} is not its bytes (${m.kind}); kept as it is.`)
        await update(accountId, assetId, { mismatches: [...(record.mismatches ?? []), ...fresh].slice(-MAX_MISMATCHES) })
      })
    },

    async folder(accountId: string): Promise<AssetsFolderState | null> {
      return (await database.driveAccounts.get(accountId))?.assetsFolder ?? null
    },

    async setFolder(accountId: string, state: AssetsFolderState): Promise<void> {
      const clean: AssetsFolderState = { ...state, lostIds: [...new Set(state.lostIds ?? [])].slice(0, MAX_LOST_FOLDERS) }
      for (const key of Object.keys(clean) as (keyof AssetsFolderState)[]) if (clean[key] === undefined) delete clean[key]
      if (!(await database.driveAccounts.update(accountId, { assetsFolder: clean }))) throw new Error(`Conta desconhecida: ${accountId}`)
    },
  }
}

export type AssetSyncStore = ReturnType<typeof createAssetSyncStore>
