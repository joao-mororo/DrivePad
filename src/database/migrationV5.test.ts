import Dexie from 'dexie'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createNotesRepository } from '@/services/storage/notesRepository'
import { DrivePadDatabase } from './db'
import { createDatabaseStatus } from './databaseStatus'
import { SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4 } from './schema'

/** The database as the published version of the app opens it. */
function v4(name = `test-${crypto.randomUUID()}`) {
  const old = new Dexie(name)
  old.version(1).stores(SCHEMA_V1)
  old.version(2).stores(SCHEMA_V2)
  old.version(3).stores(SCHEMA_V3)
  old.version(4).stores(SCHEMA_V4)
  return old
}
const TABLES = Object.keys(SCHEMA_V4)
const everything = async (db: Dexie) => Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, await db.table(t).toArray()])))

async function filled() {
  const old = v4()
  await old.table('notes').bulkAdd(
    Array.from({ length: 60 }, (_, i) => ({
      id: `n${i}`, title: `Nota ${i}`, content: `# Olá ${i} 😀\r\n![x](drivepad-asset:antes)`, ...(i % 2 ? { format: 'markdown' } : {}), createdAt: i, updatedAt: i, deletedAt: i % 7 ? null : 5,
      accountId: i % 3 ? 'alice' : null, driveFileId: i % 3 ? `f${i}` : null, ...(i % 4 ? { folderId: 'p' } : {}), syncStatus: 'pending', localVersion: 2, syncedVersion: 1, remoteMd5: 'abc',
      conflict: i === 4 ? { kind: 'modified', remoteContent: 'outra' } : null,
    })),
  )
  await old.table('folders').bulkAdd([{ id: 'p', parentId: null, accountId: 'alice', name: 'Pasta' }, { id: 'q', parentId: 'p', accountId: 'alice', name: 'Sub' }])
  await old.table('noteRevisions').bulkAdd([{ noteId: 'n1', content: 'v0', createdAt: 1 }, { noteId: 'n1', content: 'v1', createdAt: 2 }])
  await old.table('syncQueue').bulkAdd([{ noteId: 'n1', operation: 'upsert', status: 'failed', nextAttemptAt: 9 }, { noteId: 'p', entity: 'folder', operation: 'upsert', status: 'pending', nextAttemptAt: 0 }])
  await old.table('settings').add({ id: 'app', theme: 'dark', preferences: { fontSize: 17 } })
  await old.table('driveAccounts').add({ accountId: 'alice', email: 'a@x', folderId: 'root' })
  return old
}

afterEach(() => vi.restoreAllMocks())

/** A tab that does not let go of the database. */
const stubborn = (name: string) =>
  new Promise<IDBDatabase>((resolve) => {
    const request = indexedDB.open(name)
    request.onsuccess = () => resolve(request.result)
  })
const until = (status: ReturnType<typeof createDatabaseStatus>, wanted: string) => vi.waitFor(() => expect(status.getStatus()).toBe(wanted))

describe('v4 → v5 (images)', () => {
  it('a new database has every table', async () => {
    const db = new DrivePadDatabase(`test-${crypto.randomUUID()}`)
    await db.open()
    expect(db.verno).toBe(5)
    expect(db.tables.map((t) => t.name).sort()).toEqual([...TABLES, 'assetBlobs', 'assetFiles', 'assets'].sort())
    await db.delete()
  })

  it('an empty one is updated', async () => {
    const old = v4()
    await old.open()
    old.close()
    const db = new DrivePadDatabase(old.name)
    await db.open()
    expect([db.verno, await db.notes.count(), await db.assets.count()]).toEqual([5, 0, 0])
    await db.delete()
  })

  it('notes, folders, copies, queue, settings and accounts stay exactly as they were', async () => {
    const old = await filled()
    const before = await everything(old)
    old.close()
    const writes = [vi.spyOn(IDBObjectStore.prototype, 'put'), vi.spyOn(IDBObjectStore.prototype, 'add'), vi.spyOn(IDBObjectStore.prototype, 'delete'), vi.spyOn(IDBObjectStore.prototype, 'clear')]
    const db = new DrivePadDatabase(old.name)
    await db.open()
    for (const write of writes) expect(write).not.toHaveBeenCalled()
    expect(await everything(db)).toEqual(before)
    expect([await db.assets.count(), await db.assetBlobs.count(), await db.assetFiles.count()]).toEqual([0, 0, 0])
    db.close()
    await db.open() // closed and opened again
    expect(await everything(db)).toEqual(before)
    await db.delete()
  })

  it('the previous version of the app still opens and writes in it, and the images stay', async () => {
    const old = await filled()
    old.close()
    const db = new DrivePadDatabase(old.name)
    await db.assetBlobs.add({ id: 'a', blob: new Blob(['x']) })
    db.close()
    await old.open()
    await old.table('notes').update('n1', { content: 'da versão anterior' })
    old.close()
    await db.open()
    expect((await db.notes.get('n1'))?.content).toBe('da versão anterior')
    expect(await db.assetBlobs.count()).toBe(1)
    await db.delete()
  })
})

describe('with another tab open', () => {
  it('a tab that keeps writing lets the update through, and loses nothing', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {}) // Dexie tells that it closed the connection
    const old = await filled()
    // The repository of the app over the old database, as in the open tab.
    const tab = createNotesRepository(old as DrivePadDatabase)
    const written = new Map<string, string>()
    let stop = false
    const writing = (async () => {
      for (let i = 0; !stop; i++) {
        const note = await tab.create({ title: `digitada ${i}`, content: `texto ${i}` })
        await tab.updateContent(note.id, `texto ${i} completo`, `texto ${i}`)
        written.set(note.id, `texto ${i} completo`)
      }
    })()
    await vi.waitFor(() => expect(written.size).toBeGreaterThan(3))
    const db = new DrivePadDatabase(old.name)
    await db.open()
    const during = written.size
    await vi.waitFor(() => expect(written.size).toBeGreaterThan(during + 3)) // goes on, after the update
    stop = true
    await writing
    for (const [id, content] of written) expect((await db.notes.get(id))?.content).toBe(content)
    expect(await db.notes.count()).toBe(60 + written.size)
    old.close()
    await db.delete()
  })

  it('a tab that does not let go: the status says so, and the update goes on when it is closed', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const old = await filled()
    const before = await everything(old)
    old.close()
    const tab = await stubborn(old.name)
    const db = new DrivePadDatabase(old.name)
    const status = createDatabaseStatus(db)
    const seen: string[] = []
    status.subscribe(() => seen.push(status.getStatus()))
    const opening = status.open()
    await until(status, 'blocked')
    await new Promise((r) => setTimeout(r, 50))
    expect([status.getStatus(), tab.version]).toEqual(['blocked', 40]) // nothing is forced
    tab.close()
    await opening
    expect(seen).toEqual(['blocked', 'ready'])
    expect(await everything(db)).toEqual(before)
    await db.delete()
  })
})

describe('if the update fails', () => {
  it('halfway: all of it is undone, the data is intact, and it can be tried again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const old = await filled()
    const before = await everything(old)
    old.close()
    const create = IDBDatabase.prototype.createObjectStore
    const created: string[] = []
    const spy = vi.spyOn(IDBDatabase.prototype, 'createObjectStore').mockImplementation(function (this: IDBDatabase, name, options) {
      if (created.length === 2) throw new DOMException('disk', 'UnknownError')
      created.push(name)
      return create.call(this, name, options)
    })
    const db = new DrivePadDatabase(old.name)
    const status = createDatabaseStatus(db)
    await status.open()
    expect(status.getStatus()).toBe('failed')
    expect(created).toHaveLength(2) // it really was halfway
    db.close()
    spy.mockRestore()

    const raw = await stubborn(old.name)
    expect([raw.version, [...raw.objectStoreNames].sort()]).toEqual([40, [...TABLES].sort()])
    raw.close()
    await old.open()
    expect(await everything(old)).toEqual(before)
    old.close()

    await status.open()
    expect(status.getStatus()).toBe('ready')
    expect([db.verno, await everything(db)]).toEqual([5, before])
    await db.delete()
  })
})
