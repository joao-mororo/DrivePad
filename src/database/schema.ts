/**
 * Dexie schema history. Never edit a published version: add a new one.
 * Only indexed fields are listed; other properties are stored as-is.
 */
export const DB_NAME = 'drivepad'

export const SCHEMA_V1 = {
  notes: 'id, updatedAt, deletedAt, syncStatus, driveFileId',
  syncQueue: '++id, &noteId, status, nextAttemptAt',
  settings: 'id',
} as const

/** v2 (Phase 2): Google accounts and their DrivePad folder. Additive only. */
export const SCHEMA_V2 = {
  ...SCHEMA_V1,
  driveAccounts: 'accountId, email',
} as const

/**
 * v3 (Phase 2, sync): notes know their account; recovery copies.
 * Upgrade adds the new note/account fields with neutral values (see db.ts).
 */
export const SCHEMA_V3 = {
  ...SCHEMA_V2,
  notes: 'id, updatedAt, deletedAt, syncStatus, driveFileId, accountId',
  noteRevisions: '++id, noteId, createdAt',
} as const

/**
 * v4 (folders): new table and an index. No upgrade function: existing notes are
 * not rewritten (a note without `folderId` is in the root).
 */
export const SCHEMA_V4 = {
  ...SCHEMA_V3,
  notes: 'id, updatedAt, deletedAt, syncStatus, driveFileId, accountId, folderId',
  folders: 'id, parentId, accountId',
} as const

/**
 * v5 (images): only new tables, and no upgrade function. Existing records are not
 * touched, and a window still on v4 keeps working. The bytes are in a table of
 * their own so that listing images never loads them.
 */
export const SCHEMA_V5 = {
  ...SCHEMA_V4,
  assets: 'id, sha256',
  assetBlobs: 'id',
  assetFiles: '[accountId+assetId], assetId',
} as const
