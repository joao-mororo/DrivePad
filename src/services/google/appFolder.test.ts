import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DrivePadDatabase } from '@/database/db'
import { createAccountsRepository, type AccountsRepository } from '@/services/storage/accountsRepository'
import { FakeDrive, tokenFor } from '@/test/fakeDrive'
import type { DriveUser } from '@/types/google'
import { memoryLock, type WithLock } from '@/utils/lock'
import { AppFolderError, createAppFolderService, pickCanonicalFolder } from './appFolder'
import { APP_FOLDER_MARKER, APP_FOLDER_NAME, FOLDER_MIME_TYPE, isReleased } from './driveClient'
import { AuthRequiredError, DriveApiError } from './driveErrors'

let database: DrivePadDatabase
let accounts: AccountsRepository
let drive: FakeDrive
let alice: DriveUser
let bob: DriveUser

/** A "device": its own local database, lock and Drive client signed in as `user`. */
function device(user: DriveUser, opts: { db?: DrivePadDatabase; withLock?: WithLock } = {}) {
  const repo = opts.db ? createAccountsRepository(opts.db) : accounts
  const api = drive.client(async () => tokenFor(user))
  return { repo, api, folders: createAppFolderService({ drive: api, accounts: repo, withLock: opts.withLock ?? memoryLock }) }
}

beforeEach(async () => {
  database = new DrivePadDatabase(`test-${crypto.randomUUID()}`)
  await database.open()
  accounts = createAccountsRepository(database)
  drive = new FakeDrive()
  alice = drive.addUser('alice')
  bob = drive.addUser('bob')
})
afterEach(() => database.delete())

describe('creation', () => {
  it('creates a single "DrivePad" folder with the private marker and stores its ID for the account', async () => {
    const { folders } = device(alice)
    await accounts.connect(alice)
    const result = await folders.ensure('alice')

    expect(result).toMatchObject({ outcome: 'created', lostFolderId: null, duplicateFolderIds: [] })
    const [folder] = drive.appFolders('alice')
    expect(drive.appFolders('alice')).toHaveLength(1)
    expect(folder).toMatchObject({
      id: result.folderId,
      name: APP_FOLDER_NAME,
      mimeType: FOLDER_MIME_TYPE,
      appProperties: { [APP_FOLDER_MARKER.key]: APP_FOLDER_MARKER.value },
    })
    expect(await accounts.get('alice')).toMatchObject({ folderId: result.folderId })
    expect((await accounts.get('alice'))?.folderCheckedAt).toBeTypeOf('number')
  })

  it('ignores folders the user created by hand with the same name', async () => {
    const manual = drive.addUserFile('alice', { name: 'DrivePad', mimeType: FOLDER_MIME_TYPE })
    const { folders } = device(alice)
    await accounts.connect(alice)
    const result = await folders.ensure('alice')
    expect(result.outcome).toBe('created')
    expect(result.folderId).not.toBe(manual.id)
  })

  it('concurrent ensure() calls on one device create only one folder', async () => {
    const { folders } = device(alice)
    await accounts.connect(alice)
    const results = await Promise.all([folders.ensure('alice'), folders.ensure('alice'), folders.ensure('alice')])
    expect(new Set(results.map((r) => r.folderId)).size).toBe(1)
    expect(drive.count('createAppFolder')).toBe(1)
    expect(drive.appFolders('alice')).toHaveLength(1)
  })
})

describe('recovery and reuse', () => {
  it('reuses the stored folder ID without searching for or creating another', async () => {
    const { folders } = device(alice)
    await accounts.connect(alice)
    const first = await folders.ensure('alice')
    const second = await folders.ensure('alice')
    expect(second).toMatchObject({ folderId: first.folderId, outcome: 'reused' })
    expect(drive.count('createAppFolder')).toBe(1)
  })

  it('references the folder by ID: renaming it in Drive does not matter', async () => {
    const { folders } = device(alice)
    await accounts.connect(alice)
    const { folderId } = await folders.ensure('alice')
    drive.files.get(folderId)!.name = 'Minhas notas'
    expect(await folders.ensure('alice')).toMatchObject({ folderId, outcome: 'reused' })
  })

  it('recovers the folder another device already created, without creating a duplicate', async () => {
    const otherDb = new DrivePadDatabase(`test-${crypto.randomUUID()}`)
    const laptop = device(alice, { db: otherDb })
    await laptop.repo.connect(alice)
    const created = await laptop.folders.ensure('alice')

    const phone = device(alice)
    await phone.repo.connect(alice)
    const found = await phone.folders.ensure('alice')

    expect(found).toMatchObject({ folderId: created.folderId, outcome: 'found' })
    expect(drive.appFolders('alice')).toHaveLength(1)
    await otherDb.delete()
  })

  it('finds a new folder when the stored one was trashed, reporting the lost ID', async () => {
    const { folders } = device(alice)
    await accounts.connect(alice)
    const { folderId: old } = await folders.ensure('alice')
    drive.files.get(old)!.trashed = true

    const result = await folders.ensure('alice')
    expect(result).toMatchObject({ outcome: 'created', lostFolderId: old })
    expect(result.folderId).not.toBe(old)
    expect(await accounts.get('alice')).toMatchObject({ folderId: result.folderId })
  })

  it('falls back to another existing DrivePad folder when the stored one disappeared', async () => {
    const { folders, api } = device(alice)
    await accounts.connect(alice)
    const spare = await api.createAppFolder()
    await accounts.setFolder('alice', 'missingFolderId123')
    expect(await folders.ensure('alice')).toMatchObject({
      folderId: spare.id,
      outcome: 'found',
      lostFolderId: 'missingFolderId123',
    })
  })
})

describe('duplicates across devices', () => {
  it('two devices racing to create converge on the oldest folder and let go of the empty loser, without deleting it', async () => {
    const dbA = new DrivePadDatabase(`test-${crypto.randomUUID()}`)
    const dbB = new DrivePadDatabase(`test-${crypto.randomUUID()}`)
    // Separate devices: separate locks, so nothing serializes them.
    const a = device(alice, { db: dbA, withLock: (_n, fn) => fn() })
    const b = device(alice, { db: dbB, withLock: (_n, fn) => fn() })
    await a.repo.connect(alice)
    await b.repo.connect(alice)

    const [ra, rb] = await Promise.all([a.folders.ensure('alice'), b.folders.ensure('alice')])

    expect(drive.count('createAppFolder')).toBe(2) // the race really happened
    expect(ra.folderId).toBe(rb.folderId)
    expect(drive.appFolders('alice')).toHaveLength(1)
    expect([...drive.files.values()].filter((f) => isReleased(f) && !f.trashed)).toHaveLength(1)
    await dbA.delete()
    await dbB.delete()
  })

  it('a stored folder that is an empty duplicate switches to the canonical one', async () => {
    const { folders, api } = device(alice)
    await accounts.connect(alice)
    const older = await api.createAppFolder()
    const newer = await api.createAppFolder()
    await accounts.setFolder('alice', newer.id)

    expect(await folders.ensure('alice')).toMatchObject({ folderId: older.id, outcome: 'switched' })
    expect(drive.files.get(newer.id)?.trashed).toBe(false) // never deleted behind another device's back
  })

  it('keeps a duplicate that already holds files and reports it instead of touching it', async () => {
    const { folders, api } = device(alice)
    await accounts.connect(alice)
    await api.createAppFolder()
    const newer = await api.createAppFolder()
    drive.addAppFile('alice', { name: 'nota.txt', parents: [newer.id] })
    await accounts.setFolder('alice', newer.id)

    const result = await folders.ensure('alice')
    expect(result.folderId).toBe(newer.id)
    expect(result.duplicateFolderIds).toHaveLength(1)
    expect(drive.appFolders('alice')).toHaveLength(2)
  })

  it('pickCanonicalFolder is deterministic: oldest first, then lowest ID', () => {
    const f = (id: string, createdTime: string) => ({ id, name: 'DrivePad', mimeType: FOLDER_MIME_TYPE, createdTime, trashed: false })
    expect(pickCanonicalFolder([f('b', '2026-01-02T00:00:00Z'), f('a', '2026-01-03T00:00:00Z')]).id).toBe('b')
    expect(pickCanonicalFolder([f('d', '2026-01-02T00:00:00Z'), f('c', '2026-01-02T00:00:00Z')]).id).toBe('c')
  })
})

describe('isolation between accounts', () => {
  it('each account gets its own folder and its own stored ID', async () => {
    await accounts.connect(alice)
    const ra = await device(alice).folders.ensure('alice')
    await accounts.connect(bob)
    const rb = await device(bob).folders.ensure('bob')

    expect(ra.folderId).not.toBe(rb.folderId)
    expect(drive.appFolders('alice').map((f) => f.id)).toEqual([ra.folderId])
    expect(drive.appFolders('bob').map((f) => f.id)).toEqual([rb.folderId])
    expect((await accounts.get('alice'))?.folderId).toBe(ra.folderId)
    expect((await accounts.get('bob'))?.folderId).toBe(rb.folderId)
  })

  it("never adopts another account's folder, even if its ID ends up stored for the wrong account", async () => {
    await accounts.connect(alice)
    const ra = await device(alice).folders.ensure('alice')
    await accounts.connect(bob)
    await accounts.setFolder('bob', ra.folderId) // corrupted/foreign reference

    const rb = await device(bob).folders.ensure('bob')
    expect(rb.folderId).not.toBe(ra.folderId)
    expect(rb.lostFolderId).toBe(ra.folderId)
    expect(drive.calls.filter((c) => c.userId === 'bob' && c.method === 'releaseFolder')).toHaveLength(0)
    expect(drive.files.get(ra.folderId)?.trashed).toBe(false)
  })

  it("switching back to an account reuses that account's folder", async () => {
    await accounts.connect(alice)
    const ra = await device(alice).folders.ensure('alice')
    await accounts.connect(bob)
    await device(bob).folders.ensure('bob')
    await accounts.connect(alice)
    expect(await device(alice).folders.ensure('alice')).toMatchObject({ folderId: ra.folderId, outcome: 'reused' })
  })
})

describe('errors', () => {
  it('maps an expired token to an auth error and stores nothing', async () => {
    await accounts.connect(alice)
    const folders = createAppFolderService({
      drive: drive.client(async () => {
        throw new AuthRequiredError()
      }),
      accounts,
      withLock: memoryLock,
    })
    await expect(folders.ensure('alice')).rejects.toMatchObject({ name: 'AppFolderError', kind: 'auth' })
    expect((await accounts.get('alice'))?.folderId).toBeNull()
  })

  it('a network failure while creating is retryable and leaves no half state', async () => {
    const { folders } = device(alice)
    await accounts.connect(alice)
    drive.failNext('createAppFolder', new DriveApiError('network', 0, 'offline'))
    const error = await folders.ensure('alice').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(AppFolderError)
    expect(error).toMatchObject({ kind: 'network', retryable: true })
    expect((await accounts.get('alice'))?.folderId).toBeNull()
    // Retrying works and still yields exactly one folder.
    await folders.ensure('alice')
    expect(drive.appFolders('alice')).toHaveLength(1)
  })

  it('a permission error while searching is not retryable', async () => {
    const { folders } = device(alice)
    await accounts.connect(alice)
    drive.failNext('findAppFolders', new DriveApiError('permission', 403, 'insufficientPermissions'))
    await expect(folders.ensure('alice')).rejects.toMatchObject({ kind: 'permission', retryable: false })
  })

  it('refuses unknown accounts', async () => {
    await expect(device(alice).folders.ensure('alice')).rejects.toMatchObject({ kind: 'no-account' })
  })
})
