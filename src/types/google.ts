import type { AssetsFolderState } from './asset'

/** The Google account connected to DrivePad, as stored locally. */
export interface DriveAccount {
  /** Drive `about.user.permissionId`: stable per Google account; the key for everything remote. */
  accountId: string
  email: string
  displayName: string
  photoUrl: string | null
  /** ID of this account's DrivePad folder. The folder is always referenced by ID, never by name. */
  folderId: string | null
  /** When the folder was last confirmed to exist and be usable (epoch ms). */
  folderCheckedAt: number | null
  /**
   * The folder used before `folderId`, gone from Drive, while sync has not dealt with it yet.
   * Kept here because whoever notices the loss (the connection, another tab) may not be who deals with it.
   */
  lostFolderId?: string | null
  /** When `folderId` was created, while Drive has not shown it yet. Not finding it then does not mean it was lost. */
  folderUnseenSince?: number
  /** True for the account currently connected on this device (at most one). */
  connected: boolean
  connectedAt: number
  disconnectedAt: number | null
  /** When the user decided which pre-existing local notes to link to this account (null = not asked yet). */
  linkDecisionAt: number | null
  /** The folder of images (docs/ARCHITECTURE.md §11.8). Written only by the sync of images. */
  assetsFolder?: AssetsFolderState
}

/** Drive file metadata. Note fields are present for files, not folders. */
export interface DriveFile {
  id: string
  name: string
  mimeType: string
  createdTime: string
  trashed: boolean
  /** False when the file is only in the trash because a folder above it is. */
  explicitlyTrashed?: boolean
  appProperties?: Record<string, string>
  parents?: string[]
  md5Checksum?: string
  /** Monotonic per-file change counter (int64 as string). */
  version?: string
  modifiedTime?: string
  /** Bytes of the content (int64 as string). Asked for only for images. */
  size?: string
  /** SHA-256 of the content, as Drive computed it. Asked for only for images. */
  sha256Checksum?: string
}

export interface DriveUser {
  permissionId: string
  emailAddress: string
  displayName: string
  photoLink?: string
}
