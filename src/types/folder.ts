/**
 * A folder of notes. The hierarchy is made of IDs (`parentId`), never of names
 * or paths. The same ID identifies the folder on every device (it is stored in
 * the Drive folder's appProperties).
 */
export interface Folder {
  id: string
  name: string
  /** Null = root (the DrivePad folder itself). */
  parentId: string | null
  /** Google account the folder syncs with; null = only on this device. */
  accountId: string | null
  createdAt: number
  updatedAt: number
  /** Tombstone: keeps the deletion known until (and after) Drive confirms it. */
  deletedAt: number | null
  /** `synced`: nothing to send. Anything else has an item in the sync queue. */
  syncStatus: 'pending' | 'synced'
  // --- Remote identity and three-way base, written when Drive confirms (docs/ARCHITECTURE.md §10) ---
  driveFolderId: string | null
  /** Name of the Drive folder at the last sync. */
  remoteName: string | null
  /** Drive `version` at the last sync. */
  remoteVersion: string | null
  /** Local name at the last sync. */
  syncedName: string | null
  /** Local parent at the last sync (null = root; meaningful only with a driveFolderId). */
  syncedParentId: string | null
  /** When Drive confirmed the creation, while it has not shown the folder yet. Not finding it then says nothing. */
  unseenSince?: number
}
