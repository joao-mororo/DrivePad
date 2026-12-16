import type { DrivePadDatabase } from '@/database/db'
import type { SyncOperation, SyncQueueItem } from '@/types/note'

/**
 * Adds (or coalesces) the sync operation for a note or a folder.
 *
 * There is at most one queue item per note or folder (unique index on `noteId`): the
 * latest intent wins (`delete` replaces `upsert` and vice versa). Must be called
 * inside a transaction that includes `syncQueue`, together with the note write,
 * so the two can never get out of step.
 */
export async function enqueue(
  database: DrivePadDatabase,
  noteId: string,
  operation: SyncOperation,
  now: number,
  entity?: 'folder',
): Promise<void> {
  const existing = await database.syncQueue.where('noteId').equals(noteId).first()
  if (existing?.id !== undefined) {
    // If the item is being processed right now, the sync engine compares
    // versions when it finishes and will not drop it while work remains.
    await database.syncQueue.update(existing.id, {
      operation,
      status: 'pending',
      retryCount: 0,
      nextAttemptAt: now,
      lastError: null,
    })
    return
  }
  const item: SyncQueueItem = {
    noteId,
    ...(entity ? { entity } : {}),
    operation,
    createdAt: now,
    retryCount: 0,
    status: 'pending',
    nextAttemptAt: now,
    lastError: null,
  }
  await database.syncQueue.add(item)
}

export function createSyncQueueRepository(database: DrivePadDatabase) {
  return {
    count: () => database.syncQueue.count(),
    list: () => database.syncQueue.orderBy('id').toArray(),
    getForNote: (noteId: string) =>
      database.syncQueue.where('noteId').equals(noteId).first(),
  }
}
