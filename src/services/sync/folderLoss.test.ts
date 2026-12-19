import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAccountService } from '@/services/google/accountService'
import { APP_FOLDER_MARKER, FOLDER_MIME_TYPE, isAppFolder, NOTE_ID_KEY } from '@/services/google/driveClient'
import { AuthRequiredError, DriveApiError } from '@/services/google/driveErrors'
import { SERVER_CAPABILITIES, type ServerAuth } from '@/services/google/serverAuth'
import { fakeAuth, FakeDrive, tokenFor } from '@/test/fakeDrive'
import { createDevice, type Device } from '@/test/syncHarness'
import type { DriveUser } from '@/types/google'
import { createMemoryLock } from '@/utils/lock'
import { createConflictResolver } from './conflictResolution'
import { createSyncScheduler } from './syncScheduler'

/**
 * The DrivePad folder disappears (trash, deleted forever, replaced by another
 * one). Whatever happens, that is never taken for the deletion of the notes.
 * Except where said otherwise, everything goes through the whole path of the
 * app: the connection prepares the folder first, and only then sync runs.
 */

type Mode = 'gis' | 'server'

let drive: FakeDrive
let alice: DriveUser
const closing: (() => unknown)[] = []

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  drive = new FakeDrive()
  alice = drive.addUser('alice')
})
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close()
  vi.restoreAllMocks()
})

const device = async (options?: { allowFolderCreation?: boolean }) => {
  const d = await createDevice(drive, alice, options)
  closing.push(d.close)
  return d
}

/** The app being opened on a device: the remembered account, its connection, and sync started by it. */
async function openApp(d: Device, mode: Mode, { allowFolderCreation = true } = {}) {
  const gis = fakeAuth(null)
  gis.nextUser = alice
  const server = {
    ...gis,
    capabilities: SERVER_CAPABILITIES,
    async resume() {
      gis.restore(alice)
      return { permissionId: alice.permissionId, email: alice.emailAddress }
    },
  }
  const account = createAccountService({
    auth: mode === 'server' ? (server as unknown as ServerAuth) : gis,
    drive: drive.client(() => gis.getAccessToken()),
    identify: drive.identify,
    accounts: d.accounts,
    withLock: createMemoryLock(),
    allowFolderCreation,
  })
  const scheduler = createSyncScheduler({ engine: { run: (_id, shouldContinue) => d.sync(shouldContinue) }, account })
  scheduler.start()
  closing.push(scheduler.stop)
  await account.init()
  expect(account.getState().status).toBe('needs-auth')
  const connected = await (mode === 'server' ? account.resumeSilently() : account.reauthorize())
  const sync = async () => {
    await scheduler.syncNow()
    await vi.waitFor(() => expect(scheduler.getState().running).toBe(false))
    return scheduler.getState().lastResult
  }
  // The first run is over, unless the authorization ended meanwhile (then its result is not kept).
  await vi.waitFor(() => {
    expect(scheduler.getState().running).toBe(false)
    if (account.getState().status === 'connected') expect(scheduler.getState().lastResult).not.toBeNull()
  })
  return { account, scheduler, sync, connected, close: scheduler.stop }
}

const rootOf = () => drive.appFolders('alice')[0]
const create = (d: Device, title: string, content: string, folderId?: string) => d.notes.create({ title, content, accountId: 'alice', folderId })
const deletedNotes = async (d: Device) => (await d.db.notes.toArray()).filter((n) => n.deletedAt !== null).map((n) => n.title)
/** How the folder is lost. */
const losses = {
  'deleted forever': () => void removeForever(rootOf().id),
  'in the trash': () => void drive.userTrash(rootOf().id),
}
/** Deleting a folder forever takes everything inside. */
function removeForever(id: string) {
  for (const file of [...drive.files.values()]) if (file.parents.includes(id)) removeForever(file.id)
  drive.userDeleteForever(id)
}

describe.each(['gis', 'server'] as const)('the folder was lost while the app was closed (%s sign-in)', (mode) => {
  it.each(Object.keys(losses) as (keyof typeof losses)[])('%s: every note is sent again to the new folder, none is deleted', async (how) => {
    const d = await device()
    const folderId = await d.folder('Estudos')
    const synced = await create(d, 'Enviada', 'a')
    const inFolder = await create(d, 'Na pasta', 'b', folderId)
    const edited = await create(d, 'Editada', 'c')
    const removed = await create(d, 'Excluída', 'd')
    await d.sync()
    await d.notes.remove(removed.id)
    await d.sync()
    const before = (await d.db.notes.toArray()).map((n) => [n.id, n.createdAt])
    const revisions = await d.db.noteRevisions.count()
    const old = rootOf().id
    await d.notes.updateContent(edited.id, 'c2')
    const pending = await create(d, 'Nunca enviada', 'e')
    losses[how]()

    const app = await openApp(d, mode)
    expect(app.connected).toEqual({ ok: true })
    expect(app.scheduler.getState().lastResult).toMatchObject({ status: 'ok', deleted: 0, conflicts: 0 })
    await app.sync()

    expect(rootOf().id).not.toBe(old)
    expect(await deletedNotes(d)).toEqual(['Excluída'])
    expect(await d.tree()).toEqual(['Editada', 'Enviada', 'Estudos /', 'Estudos / Na pasta', 'Nunca enviada'].sort())
    expect(drive.tree('alice')).toEqual(['Editada.md', 'Enviada.md', 'Estudos/Na pasta.md', 'Nunca enviada.md'])
    expect([synced, inFolder, edited, pending].map((n) => drive.noteFile(n.id)?.content)).toEqual(['a', 'b', 'c2', 'e'])
    // Same notes, with their identity, and nothing that needed recovering.
    expect((await d.db.notes.toArray()).filter((n) => n.id !== pending.id).map((n) => [n.id, n.createdAt])).toEqual(before)
    expect(await d.db.noteRevisions.count()).toBe(revisions)
    expect(await d.queue()).toEqual([])
  })

  it('in the trash, emptied later: still nothing is deleted', async () => {
    const d = await device()
    const note = await create(d, 'Nota', 'a')
    await d.sync()
    const old = rootOf().id
    drive.userTrash(old)
    const app = await openApp(d, mode)
    removeForever(old)
    await app.sync()
    expect(await deletedNotes(d)).toEqual([])
    expect(drive.noteFile(note.id)).toMatchObject({ content: 'a', parents: [rootOf().id] })
  })

  it('restored before the app is opened: the same folder, nothing sent again', async () => {
    const d = await device()
    await create(d, 'Nota', 'a')
    await d.sync()
    const old = rootOf()
    drive.userTrash(old.id)
    old.trashed = false
    await openApp(d, mode)
    expect(drive.appFolders('alice').map((f) => f.id)).toEqual([old.id])
    expect(drive.count('createNoteFile')).toBe(1)
    expect(await deletedNotes(d)).toEqual([])
  })

  it('another valid DrivePad folder is used, and the notes go to it', async () => {
    const d = await device()
    const note = await create(d, 'Nota', 'a')
    await d.sync()
    const spare = await drive.client(async () => tokenFor(alice)).createAppFolder()
    removeForever(rootOf().id)
    await openApp(d, mode)
    expect(drive.appFolders('alice').map((f) => f.id)).toEqual([spare.id])
    expect(drive.noteFile(note.id)).toMatchObject({ content: 'a', parents: [spare.id] })
    expect(await deletedNotes(d)).toEqual([])
  })

  it('the app is closed between finding the loss and dealing with it: the next time deals with it', async () => {
    const d = await device()
    const note = await create(d, 'Nota', 'a')
    await d.sync()
    removeForever(rootOf().id)
    // The connection found the loss and created the folder, but sync never got to run.
    drive.failNext('listSubfolders', new DriveApiError('network', 0, 'offline'))
    vi.spyOn(d.store, 'relinkAfterFolderLoss').mockRejectedValueOnce(new Error('closed'))
    const first = await openApp(d, mode)
    expect(first.scheduler.getState().lastResult?.status).not.toBe('ok')
    first.close()
    const second = await openApp(d, mode)
    await second.sync()
    expect(await deletedNotes(d)).toEqual([])
    expect(drive.noteFile(note.id)?.content).toBe('a')
  })
})

describe('no folder may be created (server sign-in being validated)', () => {
  it.each(Object.keys(losses) as (keyof typeof losses)[])('%s: an error, and nothing changes on this device', async (how) => {
    const d = await device({ allowFolderCreation: false })
    const api = drive.client(async () => tokenFor(alice))
    const root = await api.createAppFolder()
    const note = await create(d, 'Nota', 'a')
    await d.sync()
    const stored = await d.db.notes.toArray()
    losses[how]()

    const app = await openApp(d, 'server', { allowFolderCreation: false })
    expect(app.connected).toMatchObject({ ok: false })
    expect(app.account.getState()).toMatchObject({ status: 'error' })
    expect(await d.sync()).toMatchObject({ status: 'error', deleted: 0 })
    expect(await d.db.notes.toArray()).toEqual(stored)
    expect(drive.count('createAppFolder')).toBe(1)
    app.close()

    // Out of the trash, or with another folder there, it goes on.
    if (drive.files.has(root.id)) drive.files.get(root.id)!.trashed = false
    else await api.createAppFolder()
    await openApp(d, 'server', { allowFolderCreation: false })
    expect(drive.noteFile(note.id)?.content).toBe('a')
    expect(await deletedNotes(d)).toEqual([])
  })
})

describe('the folder is lost while sync is running', () => {
  it.each(Object.keys(losses) as (keyof typeof losses)[])('%s: the run stops, and the next one sends everything again', async (how) => {
    for (const method of ['listSubfolders', 'listFolderFiles'] as const) {
      const d = await device()
      const folderId = await d.folder('Estudos')
      const notes = [await create(d, `A ${method}`, 'a'), await create(d, `B ${method}`, 'b', folderId)]
      await d.sync()
      let lost = false
      drive.onCall = (called) => {
        if (called === method && !lost) {
          lost = true
          losses[how]()
        }
      }
      const result = await d.sync()
      drive.onCall = null
      expect(result.deleted).toBe(0)
      expect(await deletedNotes(d)).toEqual([])
      expect((await d.db.folders.get(folderId))?.deletedAt).toBeNull()
      await d.sync()
      expect(await deletedNotes(d)).toEqual([])
      for (const n of notes) expect(drive.noteFile(n.id)).toBeDefined()
      expect((await d.note(notes[1].id))?.folderId).toBe(folderId)
    }
  })

  it('replaced by an earlier version of the app, which left no record of it: noticed by where the files are', async () => {
    const d = await device()
    const note = await create(d, 'Nota', 'a')
    await d.sync()
    const old = rootOf().id
    drive.userTrash(old)
    const other = await drive.client(async () => tokenFor(alice)).createAppFolder()
    await d.accounts.setFolder('alice', other.id)
    await d.sync()
    await d.sync()
    expect(drive.noteFile(note.id)).toMatchObject({ content: 'a', parents: [other.id] })
    removeForever(old)
    await d.sync()
    expect(await deletedNotes(d)).toEqual([])
  })
})

describe('two devices after a loss', () => {
  it('the second one takes the files the first one sent, without duplicates nor conflicts', async () => {
    const [a, b] = [await device(), await device()]
    const note = await create(a, 'Nota', 'a')
    await a.sync()
    await b.sync()
    removeForever(rootOf().id)
    await openApp(a, 'gis')
    await openApp(b, 'server')
    expect(drive.appFolders('alice')).toHaveLength(1)
    expect(drive.noteFiles('alice')).toHaveLength(1)
    for (const d of [a, b]) expect(await d.note(note.id)).toMatchObject({ content: 'a', deletedAt: null, syncStatus: 'synced' })
  })

  it('a text changed on the first one is not replaced by the older text of the second: the user decides', async () => {
    const [a, b] = [await device(), await device()]
    const note = await create(a, 'Nota', 'antigo')
    await a.sync()
    await b.sync()
    removeForever(rootOf().id)
    await openApp(a, 'gis')
    await a.notes.updateContent(note.id, 'novo')
    await a.sync()

    await openApp(b, 'gis')
    expect(drive.noteFile(note.id)?.content).toBe('novo')
    expect(await b.note(note.id)).toMatchObject({ content: 'antigo', syncStatus: 'conflict', conflict: { kind: 'modified', remoteContent: 'novo' } })
    await createConflictResolver(b.db, b.now).resolve(note.id, { type: 'keep-remote' })
    await b.sync()
    await b.notes.updateContent(note.id, 'mais novo')
    await b.sync()
    await a.sync()
    expect((await a.note(note.id))?.content).toBe('mais novo')
    expect(drive.noteFiles('alice')).toHaveLength(1)
  })
})

describe('conflicts and recovery copies', () => {
  async function inConflict() {
    const d = await device()
    const note = await create(d, 'Nota', 'base')
    await d.sync()
    await d.notes.updateContent(note.id, 'daqui')
    drive.userEdit(drive.noteFile(note.id)!.id, { content: 'de lá' })
    await d.sync()
    expect((await d.note(note.id))?.syncStatus).toBe('conflict')
    return { d, note }
  }

  it.each([
    ['keep-local', 'daqui'],
    ['keep-remote', 'de lá'],
  ] as const)('a conflict survives the loss, and %s sends the chosen text to the new folder', async (type, text) => {
    const { d, note } = await inConflict()
    const revisions = await d.revisions(note.id)
    removeForever(rootOf().id)
    const app = await openApp(d, 'gis')
    expect(await d.note(note.id)).toMatchObject({ syncStatus: 'conflict', conflict: { remoteContent: 'de lá' }, deletedAt: null })
    expect(await d.revisions(note.id)).toEqual(revisions)
    await createConflictResolver(d.db, d.now).resolve(note.id, { type })
    await app.sync()
    expect(drive.noteFile(note.id)?.content).toBe(text)
    expect(await d.note(note.id)).toMatchObject({ content: text, syncStatus: 'synced', conflict: null })
  })

  it('a note deleted here and changed in Drive keeps waiting for the decision', async () => {
    const d = await device()
    const note = await create(d, 'Nota', 'base')
    await d.sync()
    await d.notes.remove(note.id)
    drive.userEdit(drive.noteFile(note.id)!.id, { content: 'de lá' })
    await d.sync()
    removeForever(rootOf().id)
    const app = await openApp(d, 'gis')
    expect((await d.note(note.id))?.syncStatus).toBe('conflict')
    await createConflictResolver(d.db, d.now).resolve(note.id, { type: 'keep-remote' })
    await app.sync()
    expect(drive.noteFile(note.id)?.content).toBe('de lá')
    expect((await d.note(note.id))?.deletedAt).toBeNull()
  })
})

describe('duplicate DrivePad folders', () => {
  const api = () => drive.client(async () => tokenFor(alice))
  const assetsIn = (parent: string, files: string[] = []) => {
    const folder = drive.addAppFile('alice', { name: 'Assets', mimeType: FOLDER_MIME_TYPE, parents: [parent], appProperties: { drivepad: 'assets-folder' } })
    for (const name of files) drive.addAppFile('alice', { name, parents: [folder.id], mimeType: 'image/png', content: name, appProperties: { drivepad: 'asset' } })
    return folder
  }
  const isAssets = (f: { appProperties?: Record<string, string> }) => f.appProperties?.drivepad === 'assets-folder'
  const images = () =>
    [...drive.files.values()].filter((f) => f.appProperties?.drivepad === 'asset').map((f) => [f.name, f.content, drive.files.get(f.parents[0])!.parents[0]])

  it('the folder put back from the trash after it was replaced: one is kept, nothing is lost', async () => {
    const [a, b] = [await device(), await device()]
    const folderId = await a.folder('Estudos')
    const same = await create(a, 'Igual', 'i')
    const changed = await create(a, 'Mudou', 'antigo', folderId)
    await a.sync()
    await b.sync()
    const old = rootOf()
    drive.userTrash(old.id)
    await openApp(a, 'gis')
    await a.notes.updateContent(changed.id, 'novo')
    const later = await create(a, 'Depois', 'd', folderId)
    await a.sync()
    old.trashed = false

    // The other device never saw the loss; a third one starts from nothing.
    const c = await device()
    for (let round = 0; round < 4; round++) for (const d of [a, b, c]) await d.sync()
    expect(drive.appFolders('alice')).toHaveLength(1)
    for (const d of [a, b, c]) {
      expect(await deletedNotes(d)).toEqual([])
      expect(await d.tree()).toEqual(['Estudos /', 'Estudos / Depois', 'Estudos / Mudou', 'Igual'])
      expect((await d.accounts.get('alice'))?.folderId).toBe(rootOf().id)
    }
    const texts = await Promise.all([a, b, c].map(async (d) => [(await d.note(changed.id))!.content, (await d.note(changed.id))!.conflict?.remoteContent]))
    // Every device has the new text, as its own or as the other side of a conflict. None lost it.
    for (const sides of texts) expect(sides).toContain('novo')
    for (const n of [same, later]) expect(drive.files.get((await a.note(n.id))!.driveFileId!)).toBeDefined()
    expect([...drive.files.values()].some((f) => f.trashed)).toBe(false) // nothing was sent to the trash
  })

  it('`Assets` goes with the rest, and the empty duplicate is let go of', async () => {
    const d = await device()
    await d.sync()
    const root = rootOf().id
    const duplicate = await api().createAppFolder()
    const assets = assetsIn(duplicate.id, ['1.png', '2.png'])
    expect(await d.sync()).toMatchObject({ status: 'ok' })
    expect(drive.files.get(assets.id)?.parents).toEqual([root])
    expect(images()).toEqual([['1.png', '1.png', root], ['2.png', '2.png', root]])
    expect(drive.appFolders('alice').map((f) => f.id)).toEqual([root])
  })

  it('`Assets` in both: the files go to the one in use, none replaced, and only one `Assets` stays', async () => {
    const d = await device()
    await d.sync()
    const root = rootOf().id
    const kept = assetsIn(root, ['1.png'])
    const duplicate = await api().createAppFolder()
    const extra = assetsIn(duplicate.id, ['1.png', '2.png'])
    await d.sync()
    expect(images()).toEqual([['1.png', '1.png', root], ['1.png', '1.png', root], ['2.png', '2.png', root]])
    expect([...drive.files.values()].filter(isAssets).map((f) => f.id)).toEqual([kept.id])
    expect(drive.files.get(extra.id)?.trashed).toBe(false)
    expect(isAppFolder(drive.files.get(duplicate.id)!)).toBe(false)
  })

  it.each(['updateFolder', 'listChildren', 'moveFile', 'releaseFolder'] as const)('interrupted at %s: finished by the next run', async (method) => {
    const d = await device()
    await d.sync()
    const root = rootOf().id
    assetsIn(root, ['1.png'])
    const duplicate = await api().createAppFolder()
    assetsIn(duplicate.id, ['2.png'])
    assetsIn(duplicate.id, ['3.png'])
    for (const afterApply of [false, true]) {
      drive.failNext(method, new DriveApiError('network', 0, 'reset'), { afterApply })
      await d.sync()
    }
    await d.sync()
    expect(images().map(([name, , top]) => [name, top])).toEqual([['1.png', root], ['2.png', root], ['3.png', root]])
    expect(drive.appFolders('alice')).toHaveLength(1)
  })

  it('two devices, each on its own folder with notes and `Assets`, agree on one', async () => {
    const [a, b] = [await device(), await device()]
    await a.sync()
    await create(a, 'Da A', 'a')
    await a.sync()
    const second = await api().createAppFolder()
    await b.accounts.setFolder('alice', second.id)
    assetsIn(rootOf().id, ['a.png'])
    assetsIn(second.id, ['b.png'])
    const strayId = crypto.randomUUID()
    drive.addAppFile('alice', { name: 'Da B.md', parents: [second.id], content: 'b', appProperties: { [NOTE_ID_KEY]: strayId } })
    for (let round = 0; round < 3; round++) for (const d of [b, a]) await d.sync()
    expect(drive.appFolders('alice')).toHaveLength(1)
    const root = rootOf().id
    expect(images().map(([name, , top]) => [name, top]).sort()).toEqual([['a.png', root], ['b.png', root]])
    for (const d of [a, b]) {
      expect(await d.tree()).toEqual(['Da A', 'Da B'])
      expect(await deletedNotes(d)).toEqual([])
    }
    // Settled: nothing is moved back and forth.
    const moves = () => drive.count('moveFile') + drive.count('updateFolder') + drive.count('updateNoteFile')
    const before = moves()
    for (const d of [a, b]) await d.sync()
    expect(moves()).toBe(before)
  })

  it('what cannot be told to be a copy keeps its folder', async () => {
    const d = await device()
    await d.sync()
    const duplicate = await api().createAppFolder()
    drive.addAppFile('alice', { name: 'outra coisa.txt', parents: [duplicate.id], content: '?' })
    await d.sync()
    expect(drive.files.get(duplicate.id)?.appProperties).toEqual({ [APP_FOLDER_MARKER.key]: APP_FOLDER_MARKER.value })
  })
})

it('the authorization ends right after the loss is found: it is dealt with after the renewal', async () => {
  const d = await device()
  const note = await create(d, 'Nota', 'a')
  await d.sync()
  removeForever(rootOf().id)
  drive.failNext('listSubfolders', new AuthRequiredError('expired'))
  await openApp(d, 'gis')
  await openApp(d, 'gis')
  expect(drive.noteFile(note.id)?.content).toBe('a')
  expect(await deletedNotes(d)).toEqual([])
})

/** Whatever happens to the folder, on three devices and with failures, the only notes that go are the ones the user deleted: none here. */
async function randomLosses(seed: number) {
  let state = seed
  const random = (n: number) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff
    return (state >> 8) % n
  }
  const devices = [await device(), await device(), await device()]
  const written = new Map<string, string>()
  const trashed: string[] = []
  const log: string[] = []
  /** What a user could still find of a text on a device. */
  const textsOf = async (id: string) => {
    const texts = new Set<string | null | undefined>()
    for (const d of devices) {
      const note = await d.note(id)
      for (const text of [note?.content, note?.conflict?.remoteContent, ...(await d.revisions(id)).map((r) => r.content)]) texts.add(text)
    }
    return texts
  }
  /** As the app does: at times, the connection looks at the folder before sync. */
  const sync = async (d: Device) => {
    if (random(3) === 0) await d.prepareFolder().catch(() => {})
    await d.sync()
  }
  for (let step = 0; step < 30; step++) {
    const who = random(3)
    const d = devices[who]
    const notes = await d.notes.listActive()
    const root = drive.appFolders('alice')[0]
    const kind = random(12)
    log.push(`${who}:${kind}`)
    if (kind < 2) {
      const folders = await d.folders.listActive()
      const note = await create(d, `N${step}`, `${step}`, random(2) ? folders[0]?.id : undefined)
      written.set(note.id, `${step}`)
    } else if (kind === 2) await d.folder(`F${step}`)
    else if (kind < 5 && notes.length > 0) {
      const note = notes[random(notes.length)]
      if (note.conflict) continue
      await d.notes.updateContent(note.id, `${step}`, note.content)
      written.set(note.id, `${step}`)
    } else if (kind === 5 && root) {
      if (random(2)) removeForever(root.id)
      else {
        drive.userTrash(root.id)
        trashed.push(root.id)
      }
    } else if (kind === 6 && trashed.length > 0) {
      const old = drive.files.get(trashed.pop()!)
      if (old) old.trashed = false
    } else if (kind === 7) {
      const methods = ['listSubfolders', 'listFolderFiles', 'getFile', 'updateFolder', 'createNoteFile', 'moveFile', 'retireAppFolder', 'createAppFolder'] as const
      const method = methods[random(methods.length)]
      drive.failNext(method, new DriveApiError('network', 0, 'reset'), { afterApply: random(2) === 0 })
    } else await sync(d)
  }
  drive.clearFailures()
  for (let round = 0; round < 6; round++) {
    for (const d of devices) {
      await d.expireBackoff()
      await sync(d)
    }
  }
  const where = `seed ${seed}: ${log.join(' ')}`
  expect(drive.appFolders('alice').length, where).toBe(1)
  for (const [id, text] of written) {
    for (const d of devices) expect(await d.note(id), `${where} ${id}`).toMatchObject({ deletedAt: null })
    expect(await textsOf(id), where).toContain(text)
  }
}

it('random losses, restorations and failures on three devices: no note is deleted and no text is lost', async () => {
  // The last three lost a text when the answer to a first upload was lost (see lostResponse.test.ts).
  for (const seed of [...Array.from({ length: 25 }, (_, i) => i + 1), 438, 755, 930]) {
    await randomLosses(seed)
    for (const close of closing.splice(0)) await close()
    drive = new FakeDrive()
    alice = drive.addUser('alice')
  }
}, 30_000)
