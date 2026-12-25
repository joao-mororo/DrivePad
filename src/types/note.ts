/** How the content is interpreted. It is always stored as the plain source text. */
export type NoteFormat = 'text' | 'markdown'

export type SyncStatus = 'pending' | 'syncing' | 'synced' | 'error' | 'conflict'

/**
 * Remote version kept aside when a concurrent change is detected.
 * - `modified`: content changed locally and in Drive.
 * - `deleted-remotely`: changed locally, but trashed/removed in Drive.
 * - `modified-after-delete`: deleted locally, but changed in Drive.
 */
export interface NoteConflict {
  kind: 'modified' | 'deleted-remotely' | 'modified-after-delete'
  remoteTitle: string | null
  remoteContent: string | null
  remoteMd5: string | null
  remoteName: string | null
  remoteVersion: string | null
  remoteModifiedTime: string | null
  detectedAt: number
}

/** A copy of a note's text kept for recovery (conflicts, remote deletions). */
export interface NoteRevision {
  id?: number
  noteId: string
  accountId: string | null
  title: string
  content: string
  /** Absent = plain text (copies made before Markdown support). */
  format?: NoteFormat
  source: 'local' | 'remote'
  /**
   * `replaced-while-editing`: a version that arrived (sync, another tab) while
   * this device had unsaved typing on the same note, and was replaced by it.
   * `overwritten`: a text that was in Drive and that another change took the place of
   * (or deleted), maybe without having seen it.
   */
  reason: 'overwritten' | 'conflict-detected' | 'conflict-resolved' | 'deleted-remotely' | 'replaced-while-editing'
  createdAt: number
}

/**
 * A text sent to Drive with no confirmation yet. The answer may have been lost after Drive
 * took it, so finding one of these there is finding what this device wrote (docs §8.4).
 */
export interface UnconfirmedUpload {
  md5: string
  title: string
  /** Name and place (local folder) the file has if this upload was taken. */
  name: string
  folderId: string | null
  localVersion: number
  at: number
}

/**
 * Drive confirmed that it created a file, but has not shown it yet (docs §8.4).
 * Until it does, not finding it says nothing about the file.
 */
export interface UnseenFile {
  since: number
  checks: number
  nextCheckAt: number
}

/**
 * The file on this device a note was opened from ("Abrir com DrivePad", "Abrir arquivo…"). Only on this device:
 * never sent to Drive. Not indexed, so it needs no change to the database.
 *
 * The browser's handle to the file (what lets DrivePad write into it) is not kept here but only for the page it was
 * given to (`sessionHandles`): a note holding one could no longer be saved in Chromium ("Failed to write blobs"
 * once the handle is read back), and handles read back may never answer.
 */
export interface LocalFileLink {
  /** The file's own name, as the system gave it. */
  name: string
  size: number
  lastModified: number
  /** MD5 of the text the file had when DrivePad last read it or wrote it. */
  hash: string
}

export interface Note {
  id: string
  /** Without extension (see `toFileName`). */
  title: string
  content: string
  /**
   * Extension for the file this note will create in Drive, for copies of files that do not have the usual one
   * (`.markdown`, none at all). Absent = the usual one of the format. Once the file exists, its own name counts.
   */
  newFileExtension?: string
  /** Absent = plain text: notes from before Markdown support are never rewritten to add it. */
  format?: NoteFormat
  createdAt: number
  updatedAt: number
  /** Tombstone: set when the note is deleted, so the deletion can propagate. */
  deletedAt: number | null
  /**
   * Google account (Drive permissionId) this note syncs with; null = local only.
   * Never changes once the note has a driveFileId (docs/ARCHITECTURE.md §8.1).
   */
  accountId: string | null
  driveFileId: string | null
  /** Drive ID for the file this note is about to create, kept from before the first attempt until one is confirmed. */
  reservedDriveId?: string | null
  /** Absent = nothing in doubt. Oldest first. */
  unconfirmed?: UnconfirmedUpload[]
  unseen?: UnseenFile
  /** MD5 of the last text this device put in Drive: if another one takes its place there, this device keeps a copy. */
  sentMd5?: string | null
  /** Folder the note is in. Absent or null = root (notes from before folders are not rewritten to add it). */
  folderId?: string | null
  syncStatus: SyncStatus
  /** Incremented on every local change (content, title, deletion, restore). */
  localVersion: number
  /** Last localVersion confirmed by the remote store. */
  syncedVersion: number
  // --- Three-way base, written on every successful sync (§8.2) ---
  /** md5Checksum of the remote file at the last sync. */
  remoteMd5: string | null
  /** Remote file name at the last sync. */
  remoteName: string | null
  /** Drive `version` at the last sync. */
  remoteVersion: string | null
  remoteModifiedTime: string | null
  /** MD5 of the local content at the last sync. */
  syncedContentHash: string | null
  /** Local title at the last sync. */
  syncedTitle: string | null
  /** Folder (local ID) the file was in at the last sync. Absent or null = root. */
  syncedFolderId?: string | null
  conflict: NoteConflict | null
  /** Absent = not opened from a file of this device. */
  localFile?: LocalFileLink
}

export type SyncOperation = 'upsert' | 'delete'
export type SyncQueueStatus = 'pending' | 'processing' | 'failed'

export interface SyncQueueItem {
  id?: number
  /** ID of the note, or of the folder when `entity` is `folder` (both are UUIDs: they never clash). */
  noteId: string
  /** Absent = note. */
  entity?: 'folder'
  operation: SyncOperation
  createdAt: number
  /** Attempts started since the last local change (reset by every new change). */
  retryCount: number
  lastAttemptAt?: number | null
  status: SyncQueueStatus
  /** Epoch ms before which the item must not be retried (backoff). */
  nextAttemptAt: number
  lastError: string | null
}
