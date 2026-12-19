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
 * - `pending`: something to do: send it (it is here) or bring it (it is not).
 * - `uploading`: being sent. Back to `pending` if the upload stops (closed tab, account changed).
 * - `synced`: in Drive, checked against its bytes, and here.
 * - `failed`: it cannot be done by trying again (an invalid image, two different images with one ID…).
 *   Looked at again only when it is shown.
 * - `missing`: neither in Drive nor here. Looked at again when it is shown.
 */
export type AssetFileStatus = 'pending' | 'uploading' | 'synced' | 'failed' | 'missing'

/**
 * Why something went wrong with an image: kept in `lastError`, for diagnosis.
 * `divergent`: Drive has different images with this ID, or another one than the one here. None is chosen.
 */
export type AssetSyncProblem =
  | 'network'
  | 'drive-quota'
  | 'local-quota'
  | 'auth'
  | 'unseen'
  | 'unverified'
  | 'divergent'
  | 'invalid-image'
  | 'damaged-download'
  | 'local-damaged'
  | 'refused'

/** A file in Drive with this asset's ID that is not its bytes. Never chosen, overwritten nor deleted. */
export interface AssetMismatch {
  driveFileId: string
  /** `different`: whole and valid, but another image. `damaged`: not what its own record says (size, SHA-256), or not an image. */
  kind: 'different' | 'damaged'
  size: number | null
  sha256: string | null
  foundAt: number
}

/**
 * An asset in one Google account. The same asset may be in several accounts,
 * or in none (docs/ARCHITECTURE.md §11.8). Rebuilt from the notes and from Drive
 * when it is lost.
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
  status: AssetFileStatus
  retryCount: number
  nextAttemptAt: number
  /** An `AssetSyncProblem`, or a message. */
  lastError: string | null
  /** When Drive was last asked about it. */
  checkedAt?: number
  mismatches?: AssetMismatch[]
}

/** Where the images of an account are in Drive. Kept with the account (`DriveAccount.assetsFolder`). */
export interface AssetsFolderState {
  /** The DrivePad folder it is in. Another one (the old one was lost) means looking for it again. */
  rootId: string
  folderId: string | null
  /** Asked for before creating the folder, so that a lost answer cannot make a second one. */
  reservedId?: string
  /** Created and confirmed, and not shown yet: not finding it then means nothing. */
  unseenSince?: number
  /** Image folders that were lost (in the trash, or in a DrivePad folder that was replaced): their files can still be restored. */
  lostIds?: string[]
  /** Last full look at the image files. */
  checkedAt?: number
}
