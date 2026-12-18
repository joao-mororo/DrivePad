export type ImageMime = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

/**
 * An image used in notes. Immutable: replacing an image means another asset,
 * so one ID always stands for the same bytes, on every device.
 * The bytes are in `AssetBlob`: listing assets never loads them.
 */
export interface Asset {
  /** UUID, the one in the notes' references (`features/assets/assetReferences.ts`). */
  id: string
  /** What the bytes are, not what the file claimed to be. */
  mime: ImageMime
  size: number
  /** As shown, i.e. after the rotation recorded by the camera. */
  width: number
  height: number
  sha256: string
  originalName: string | null
  createdAt: number
  lastUsedAt: number
}

export interface AssetBlob {
  id: string
  blob: Blob
}

/**
 * An asset in one Google account. The same asset may be in several accounts,
 * or in none. Nothing writes these records yet: they are for the sync of
 * images (docs/ARCHITECTURE.md §11.7).
 *
 * `driveFileId` is the file THIS device settled on. It is not the only one
 * there can be: two devices may each send the same asset.
 */
export interface AssetFile {
  accountId: string
  assetId: string
  driveFileId: string | null
  /** ID asked of Drive before sending, so that a retry cannot create a second file. */
  reservedDriveId: string | null
  status: 'pending' | 'uploading' | 'synced' | 'failed' | 'missing'
  retryCount: number
  nextAttemptAt: number
  lastError: string | null
}
