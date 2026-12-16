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
   */
  reason: 'conflict-detected' | 'conflict-resolved' | 'deleted-remotely' | 'replaced-while-editing'
  createdAt: number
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
