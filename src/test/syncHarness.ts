import { DrivePadDatabase } from '@/database/db'
import { byId, folderIdOf, folderPath } from '@/features/folders/folderRules'
import { createAppFolderService } from '@/services/google/appFolder'
import { createAccountsRepository } from '@/services/storage/accountsRepository'
import { createFoldersRepository } from '@/services/storage/foldersRepository'
import { createNotesRepository } from '@/services/storage/notesRepository'
import { createSyncEngine } from '@/services/sync/syncEngine'
import { createSyncStore } from '@/services/sync/syncStore'
import type { DriveUser } from '@/types/google'
import { createMemoryLock } from '@/utils/lock'
import { fakeAuth, type FakeDrive } from './fakeDrive'

/**
 * A simulated device: its own IndexedDB, queue, lock and token, sharing the
 * given FakeDrive with every other device.
 */
export async function createDevice(drive: FakeDrive, user: DriveUser | null, { allowFolderCreation = true } = {}) {
  const db = new DrivePadDatabase(`test-${crypto.randomUUID()}`)
  await db.open()
  let clock = Date.UTC(2026, 5, 1)
  const now = () => (clock += 1000)
  const auth = fakeAuth(user)
  const api = drive.client(() => auth.getAccessToken())
  const accounts = createAccountsRepository(db, now)
  const notes = createNotesRepository(db, now)
  const folders = createFoldersRepository(db, now)
  // Deterministic jitter; time advances on every call.
  const store = createSyncStore(db, now, () => 0.5)
  const engine = createSyncEngine({ drive: api, store, accounts, withLock: createMemoryLock(), allowFolderCreation })
  const appFolder = createAppFolderService({ drive: api, accounts, withLock: createMemoryLock(), allowCreate: allowFolderCreation })
  let current = user
  if (user) await accounts.connect(user)

  return {
    db,
    /** This device's clock (advances on every call). */
    now,
    auth,
    accounts,
    notes,
    folders,
    store,
    get accountId() {
      return current?.permissionId ?? null
    },
    /** Switches the signed-in Google account on this device. */
    async signIn(next: DriveUser) {
      current = next
      auth.restore(next)
      await accounts.connect(next)
    },
    sync(shouldContinue?: () => boolean) {
      if (!current) throw new Error('device has no account')
      return engine.run(current.permissionId, shouldContinue)
    },
    /** What connecting the account does before any sync. */
    prepareFolder() {
      if (!current) throw new Error('device has no account')
      return appFolder.ensure(current.permissionId)
    },
    /** Lets every failed item be retried now (skips the backoff wait). */
    async expireBackoff() {
      await db.syncQueue.toCollection().modify({ nextAttemptAt: 0 })
    },
    note: (id: string) => db.notes.get(id),
    /** Creates a folder in the signed-in account and returns its ID. */
    async folder(name: string, parentId: string | null = null) {
      const created = await folders.create({ name, parentId, accountId: current?.permissionId ?? null })
      if (!created.ok) throw new Error(created.error)
      return created.value.id
    },
    /** "Estudos / Bíblia / Gênesis" of every live note and "Estudos /" of every live folder, sorted. */
    async tree() {
      const live = byId(await folders.listActive())
      const prefix = (id: string | null) => (id === null ? '' : `${folderPath(live, id)} / `)
      return [
        ...[...live.keys()].map((id) => `${folderPath(live, id)} /`),
        ...(await notes.listActive()).map((n) => prefix(folderIdOf(n)) + n.title),
      ].sort()
    },
    async byTitle(title: string) {
      return db.notes.filter((n) => n.title === title).first()
    },
    queue: () => db.syncQueue.toArray(),
    revisions: (noteId: string) => db.noteRevisions.where('noteId').equals(noteId).toArray(),
    close: () => db.delete(),
  }
}

export type Device = Awaited<ReturnType<typeof createDevice>>
