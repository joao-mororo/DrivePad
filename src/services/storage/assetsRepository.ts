import { db as defaultDb, type DrivePadDatabase } from '@/database/db'
import { ASSET_SCHEME } from '@/features/assets/assetReferences'
import type { ValidatedImage } from '@/features/assets/validateImage'
import type { Asset } from '@/types/asset'
import { sha256 } from '@/utils/sha256'
import { isQuotaError } from './storageErrors'

/** An image could not be stored. Nothing of it was kept, and nothing else was affected. */
export class AssetStorageError extends Error {
  readonly kind: 'quota' | 'failed'
  constructor(kind: 'quota' | 'failed', cause: unknown) {
    super(kind === 'quota' ? 'Não há espaço neste dispositivo para guardar a imagem.' : 'Não foi possível guardar a imagem neste dispositivo.', { cause })
    this.name = 'AssetStorageError'
    this.kind = kind
  }
}

/** `no-blob`: known, but its bytes are not on this device. `damaged`: the bytes are not the ones that were stored. */
export type AssetState = 'ok' | 'missing' | 'no-blob' | 'damaged'

/**
 * Images on this device. An asset and its bytes are always written, and removed,
 * in the same transaction. Notes are never in it: failing to store an image
 * cannot fail the saving of a note.
 */
export function createAssetsRepository(database: DrivePadDatabase, now: () => number = Date.now) {
  return {
    /**
     * Stores an image. If the very same one is already here, that asset is returned instead:
     * inside the transaction, so not even two tabs at once can store it twice.
     */
    async create(image: ValidatedImage): Promise<Asset> {
      try {
        return await database.transaction('rw', [database.assets, database.assetBlobs], async () => {
          const timestamp = now()
          const same = await database.assets
            .where('sha256')
            .equals(image.sha256)
            .filter((a) => a.size === image.size && a.mime === image.mime)
            .first()
          if (same) {
            const used = { ...same, lastUsedAt: timestamp }
            await database.assets.put(used)
            // Put back in case the bytes were no longer here.
            if (!(await hasBlob(database, same.id))) await database.assetBlobs.put({ id: same.id, blob: image.blob })
            return used
          }
          const asset: Asset = {
            id: crypto.randomUUID(),
            mime: image.mime,
            size: image.size,
            width: image.width,
            height: image.height,
            sha256: image.sha256,
            originalName: image.originalName,
            createdAt: timestamp,
            lastUsedAt: timestamp,
          }
          await database.assets.add(asset)
          await database.assetBlobs.add({ id: asset.id, blob: image.blob })
          return asset
        })
      } catch (error) {
        throw new AssetStorageError(isQuotaError(error) ? 'quota' : 'failed', error)
      }
    },

    /**
     * An image that came from Drive, under the ID the notes use. Bytes already here under that ID are never
     * replaced: `different` means they are another image, and both are kept (this one is not stored).
     * `same`: it was here already (its bytes are put back if they were gone).
     */
    async storeAs(id: string, image: ValidatedImage): Promise<'stored' | 'same' | 'different'> {
      try {
        return await database.transaction('rw', [database.assets, database.assetBlobs], async () => {
          const existing = await database.assets.get(id)
          if (existing) {
            if (existing.sha256 !== image.sha256 || existing.size !== image.size) return 'different'
            if (!(await hasBlob(database, id))) await database.assetBlobs.put({ id, blob: image.blob })
            return 'same'
          }
          const timestamp = now()
          await database.assets.add({
            id,
            mime: image.mime,
            size: image.size,
            width: image.width,
            height: image.height,
            sha256: image.sha256,
            originalName: image.originalName,
            createdAt: timestamp,
            lastUsedAt: timestamp,
          })
          await database.assetBlobs.add({ id, blob: image.blob })
          return 'stored'
        })
      } catch (error) {
        throw new AssetStorageError(isQuotaError(error) ? 'quota' : 'failed', error)
      }
    },

    // ---- Without the bytes ----

    /** The asset with exactly these bytes, if there is one (what `create` would reuse). */
    findSame: (image: Pick<ValidatedImage, 'sha256' | 'size' | 'mime'>): Promise<Asset | undefined> =>
      database.assets
        .where('sha256')
        .equals(image.sha256)
        .filter((a) => a.size === image.size && a.mime === image.mime)
        .first(),

    get: (id: string): Promise<Asset | undefined> => database.assets.get(id),

    /** By ID. The ones that are not here are left out. */
    async getMany(ids: readonly string[]): Promise<Map<string, Asset>> {
      const assets = await database.assets.bulkGet([...new Set(ids)])
      return new Map(assets.flatMap((a) => (a ? [[a.id, a] as const] : [])))
    },

    list: (): Promise<Asset[]> => database.assets.toArray(),

    /** On this device, bytes included. Does not read them: see `check`. */
    exists: (id: string): Promise<boolean> =>
      database.transaction('r', [database.assets, database.assetBlobs], async () => !!(await database.assets.get(id)) && hasBlob(database, id)),

    // ---- The bytes ----

    async getBlob(id: string): Promise<Blob | undefined> {
      return (await database.assetBlobs.get(id))?.blob
    },

    /** Reads the whole image and compares it with what was recorded when it was stored. */
    async check(id: string): Promise<AssetState> {
      const [asset, stored] = await database.transaction('r', [database.assets, database.assetBlobs], () =>
        Promise.all([database.assets.get(id), database.assetBlobs.get(id)]),
      )
      if (!asset) return 'missing'
      if (!stored) return 'no-blob'
      if (stored.blob.size !== asset.size || stored.blob.type !== asset.mime) return 'damaged'
      // Outside the transaction, which would not wait for this.
      return (await sha256(await stored.blob.arrayBuffer())) === asset.sha256 ? 'ok' : 'damaged'
    },

    // ---- Use ----

    async touch(ids: readonly string[]): Promise<void> {
      await database.assets.where('id').anyOf(ids).modify({ lastUsedAt: now() })
    },

    /**
     * Removes an image from this device, if nothing here needs it: no note (deleted ones and both sides
     * of a conflict included), no copy kept for recovery, and no account. Never called by itself:
     * there is no automatic cleanup. Text still being typed is not known here, so the caller must save it first.
     */
    async removeUnused(id: string): Promise<'removed' | 'in-use' | 'missing'> {
      const { assets, assetBlobs, assetFiles, notes, noteRevisions } = database
      return database.transaction('rw', [assets, assetBlobs, assetFiles, notes, noteRevisions], async () => {
        if (!(await assets.get(id))) return 'missing'
        if ((await assetFiles.where('assetId').equals(id).count()) > 0) return 'in-use'
        // Anywhere in the text, even where it would not be shown as an image: when in doubt, it stays.
        const address = `${ASSET_SCHEME}${id}`.toLowerCase()
        const mentions = (text: string | null | undefined) => !!text && text.toLowerCase().includes(address)
        if (await notes.filter((n) => mentions(n.content) || mentions(n.conflict?.remoteContent)).first()) return 'in-use'
        if (await noteRevisions.filter((r) => mentions(r.content)).first()) return 'in-use'
        await assets.delete(id)
        await assetBlobs.delete(id)
        return 'removed'
      })
    },
  }
}

const hasBlob = async (database: DrivePadDatabase, id: string) => (await database.assetBlobs.where('id').equals(id).count()) > 0

export type AssetsRepository = ReturnType<typeof createAssetsRepository>

export const assetsRepository = createAssetsRepository(defaultDb)
