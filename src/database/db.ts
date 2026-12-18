import Dexie, { type EntityTable, type Table } from 'dexie'
import type { Asset, AssetBlob, AssetFile } from '@/types/asset'
import type { Folder } from '@/types/folder'
import type { DriveAccount } from '@/types/google'
import type { Note, NoteRevision, SyncQueueItem } from '@/types/note'
import type { Settings } from '@/types/settings'
import { DB_NAME, SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4, SCHEMA_V5 } from './schema'

export class DrivePadDatabase extends Dexie {
  notes!: EntityTable<Note, 'id'>
  syncQueue!: EntityTable<SyncQueueItem, 'id'>
  settings!: EntityTable<Settings, 'id'>
  driveAccounts!: EntityTable<DriveAccount, 'accountId'>
  noteRevisions!: EntityTable<NoteRevision, 'id'>
  folders!: EntityTable<Folder, 'id'>
  assets!: EntityTable<Asset, 'id'>
  assetBlobs!: EntityTable<AssetBlob, 'id'>
  /** Key: [accountId, assetId]. */
  assetFiles!: Table<AssetFile, [string, string]>

  constructor(name = DB_NAME) {
    super(name)
    this.version(1).stores(SCHEMA_V1)
    this.version(2).stores(SCHEMA_V2)
    this.version(3)
      .stores(SCHEMA_V3)
      .upgrade(async (tx) => {
        // Existing notes stay local-only (accountId null): linking is always an explicit user decision.
        await tx
          .table('notes')
          .toCollection()
          .modify((note: Partial<Note>) => {
            note.accountId ??= null
            note.remoteName ??= null
            note.remoteVersion ??= null
            note.syncedContentHash ??= null
            note.syncedTitle ??= null
          })
        await tx
          .table('driveAccounts')
          .toCollection()
          .modify((account: Partial<DriveAccount>) => {
            account.linkDecisionAt ??= null
          })
      })
    this.version(4).stores(SCHEMA_V4)
    this.version(5).stores(SCHEMA_V5)
  }
}

export const db = new DrivePadDatabase()
