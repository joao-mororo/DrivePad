import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FOLDER_ID_KEY, isReleased, NOTE_ID_KEY } from '@/services/google/driveClient'
import { AuthRequiredError, DriveApiError } from '@/services/google/driveErrors'
import { FakeDrive } from '@/test/fakeDrive'
import { createDevice, type Device } from '@/test/syncHarness'
import type { DriveUser } from '@/types/google'

let drive: FakeDrive
let alice: DriveUser
const devices: Device[] = []
const device = async (user: DriveUser | null = alice) => {
  const d = await createDevice(drive, user)
  devices.push(d)
  return d
}

beforeEach(() => {
  drive = new FakeDrive()
  alice = drive.addUser('alice')
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(devices.splice(0).map((d) => d.close()))
})

const network = () => new DriveApiError('network', 0, 'offline')
const root = () => drive.appFolders('alice')[0]
async function noteIn(d: Device, title: string, folderId: string | null = null, content = `texto de ${title}`) {
  const note = await d.notes.create({ title, content, accountId: 'alice' })
  if (folderId) await d.notes.move(note.id, folderId)
  return note
}
const calls = (method: string) => drive.calls.filter((c) => c.method === method)
/** Syncs the devices in turns until nothing changes any more. */
async function settle(...all: Device[]) {
  for (let i = 0; i < 4; i++) {
    for (const d of all) {
      await d.expireBackoff()
      expect((await d.sync()).status).toBe('ok')
    }
  }
  for (const d of all) expect(await d.queue()).toEqual([])
}
/** Estudos (Teologia) / Bíblia (Gênesis, Romanos), synced. */
async function studies(d: Device) {
  const study = await d.folder('Estudos')
  const bible = await d.folder('Bíblia', study)
  const notes = [await noteIn(d, 'Teologia', study), await noteIn(d, 'Gênesis', bible), await noteIn(d, 'Romanos', bible)]
  await d.sync()
  return { study, bible, notes }
}
const STUDIES = ['Estudos /', 'Estudos / Bíblia /', 'Estudos / Bíblia / Gênesis', 'Estudos / Bíblia / Romanos', 'Estudos / Teologia']

describe('sending folders', () => {
  it('folders made offline, with notes inside, are created parents first and then the notes', async () => {
    const laptop = await device()
    await studies(laptop)
    expect(drive.tree('alice')).toEqual(['Estudos/Bíblia/Gênesis.md', 'Estudos/Bíblia/Romanos.md', 'Estudos/Teologia.md'])
    expect(await laptop.queue()).toEqual([])
    const writes = drive.calls.filter((c) => /^create(Subfolder|NoteFile)/.test(c.method)).map((c) => c.method)
    expect(writes).toEqual(['createSubfolder', 'createSubfolder', 'createNoteFile', 'createNoteFile', 'createNoteFile'])
    expect(drive.subfolder('Estudos')!.parents).toEqual([root().id])
  })

  it('syncing again does nothing', async () => {
    const laptop = await device()
    await studies(laptop)
    const before = drive.calls.length
    await laptop.sync()
    expect(drive.calls.slice(before).map((c) => c.method)).toEqual(['getFile', 'findAppFolders', 'listSubfolders', 'listFolderFiles'])
  })

  it('moving a note changes the parent of the same file, with no upload or download', async () => {
    const laptop = await device()
    const { study, notes } = await studies(laptop)
    const fileId = drive.noteFile(notes[1].id)!.id
    await laptop.notes.move(notes[1].id, study)
    await laptop.sync()
    expect(drive.noteFile(notes[1].id)!.id).toBe(fileId)
    expect(drive.tree('alice')).toContain('Estudos/Gênesis.md')
    expect(calls('updateNoteFile').map((c) => c.args[1])).toEqual([
      { move: { from: drive.subfolder('Bíblia')!.id, to: drive.subfolder('Estudos')!.id } },
    ])
    expect(calls('downloadContent')).toHaveLength(0)
    await laptop.notes.move(notes[1].id, null)
    await laptop.sync()
    expect(drive.noteFile(notes[1].id)).toMatchObject({ id: fileId, parents: [root().id] })
    expect(await laptop.note(notes[1].id)).toMatchObject({ syncStatus: 'synced', syncedFolderId: null })
  })

  it('moving a folder moves only that folder; renaming keeps its ID', async () => {
    const laptop = await device()
    const { study, bible } = await studies(laptop)
    const driveId = drive.subfolder('Bíblia')!.id
    const before = drive.calls.length
    await laptop.folders.move(bible, null)
    await laptop.folders.rename(study, 'Faculdade')
    await laptop.sync()
    expect(drive.tree('alice')).toEqual(['Bíblia/Gênesis.md', 'Bíblia/Romanos.md', 'Faculdade/Teologia.md'])
    expect(drive.subfolder('Bíblia')!.id).toBe(driveId)
    expect(drive.calls.slice(before).filter((c) => /^(update|create|move)/.test(c.method)).map((c) => c.method)).toEqual(['updateFolder', 'updateFolder'])
  })

  it('swapping parent and child in one go never makes a cycle in Drive', async () => {
    const laptop = await device()
    const { study, bible } = await studies(laptop)
    await laptop.folders.move(bible, null)
    await laptop.folders.move(study, bible)
    expect(await laptop.sync()).toMatchObject({ status: 'ok', failed: 0 })
    expect(drive.tree('alice')).toEqual(['Bíblia/Estudos/Teologia.md', 'Bíblia/Gênesis.md', 'Bíblia/Romanos.md'])
  })

  it('edit, rename and move of a note go in a single request', async () => {
    const laptop = await device()
    const { study, notes } = await studies(laptop)
    await laptop.notes.updateContent(notes[1].id, 'novo')
    await laptop.notes.rename(notes[1].id, 'Êxodo')
    await laptop.notes.move(notes[1].id, study)
    await laptop.sync()
    expect(calls('updateNoteFile')).toHaveLength(1)
    expect(drive.noteFile(notes[1].id)).toMatchObject({ name: 'Êxodo.md', content: 'novo', parents: [drive.subfolder('Estudos')!.id] })
  })

  it('notes from before folders stay in the root: nothing is uploaded or moved', async () => {
    const laptop = await device()
    const note = await noteIn(laptop, 'Antiga')
    await laptop.sync()
    // As a database from the previous version: the fields do not exist.
    await laptop.db.notes.toCollection().modify((n) => {
      delete n.folderId
      delete n.syncedFolderId
    })
    const before = { ...(await laptop.note(note.id)) }
    const writes = () => drive.calls.filter((c) => /^(update|create|move|release)/.test(c.method)).length
    const count = writes()
    await laptop.sync()
    expect(writes()).toBe(count)
    expect(await laptop.note(note.id)).toEqual(before)
  })

  it('local-only folders and notes are never sent', async () => {
    const laptop = await device()
    const local = await laptop.folders.create({ name: 'Privada', accountId: null })
    if (!local.ok) throw new Error()
    const note = await laptop.notes.create({ title: 'segredo' })
    await laptop.notes.move(note.id, local.value.id)
    await laptop.sync()
    expect(calls('createSubfolder')).toHaveLength(0)
    expect(drive.noteFiles('alice')).toHaveLength(0)
    expect(await laptop.tree()).toEqual(['Privada /', 'Privada / segredo'])
  })
})

describe('notes created directly in a folder', () => {
  it('go to that folder in Drive, in one request, and appear there on the other device', async () => {
    const [laptop, phone] = [await device(), await device()]
    const { bible } = await studies(laptop)
    const note = await laptop.notes.create({ title: 'Êxodo', accountId: 'alice', folderId: bible })
    expect(await laptop.queue()).toMatchObject([{ noteId: note.id, operation: 'upsert' }])
    const before = drive.calls.length
    await laptop.sync()
    expect(drive.calls.slice(before).filter((c) => /^(update|create|move)/.test(c.method)).map((c) => c.method)).toEqual(['createNoteFile'])
    expect(drive.tree('alice')).toContain('Estudos/Bíblia/Êxodo.md')
    expect(await laptop.note(note.id)).toMatchObject({ syncStatus: 'synced', syncedFolderId: bible })
    await phone.sync()
    expect(await phone.tree()).toContain('Estudos / Bíblia / Êxodo')
  })

  it('offline, in a folder that is not in Drive yet: the folder goes first', async () => {
    const laptop = await device()
    const sub = await laptop.folder('B', await laptop.folder('A'))
    await laptop.notes.create({ title: 'n', accountId: 'alice', folderId: sub })
    await laptop.sync()
    expect(drive.tree('alice')).toEqual(['A/B/n.md'])
    expect(await laptop.queue()).toEqual([])
  })

  it('belong to the account of the folder: a local-only folder stays local', async () => {
    const laptop = await device()
    const local = await laptop.folders.create({ name: 'Privada', accountId: null })
    if (!local.ok) throw new Error()
    const note = await laptop.notes.create({ title: 'n', accountId: 'alice', folderId: local.value.id })
    expect(note).toMatchObject({ accountId: null, folderId: local.value.id })
    await laptop.sync()
    expect(drive.noteFiles('alice')).toHaveLength(0)
    expect(calls('createSubfolder')).toHaveLength(0)
  })

  it('go to the root, with the connected account, if the folder was deleted meanwhile', async () => {
    const laptop = await device()
    const a = await laptop.folder('A')
    await laptop.folders.remove(a)
    expect(await laptop.notes.create({ accountId: 'alice', folderId: a })).toMatchObject({ folderId: null, accountId: 'alice' })
  })
})

describe('failures and repetition', () => {
  it('a note waits for its folder: it is never created somewhere else', async () => {
    const laptop = await device()
    const a = await laptop.folder('A')
    const note = await noteIn(laptop, 'n', a)
    await noteIn(laptop, 'solta')
    drive.failNext('createSubfolder', new DriveApiError('permission', 403, 'no'))
    expect(await laptop.sync()).toMatchObject({ status: 'error', failed: 1 })
    expect(drive.tree('alice')).toEqual(['solta.md'])
    expect(await laptop.note(note.id)).toMatchObject({ syncStatus: 'pending', folderId: a })
    await laptop.expireBackoff()
    expect((await laptop.sync()).status).toBe('ok')
    expect(drive.tree('alice')).toEqual(['A/n.md', 'solta.md'])
  })

  it.each(['createSubfolder', 'createNoteFile'] as const)('a lost response of %s does not duplicate anything', async (method) => {
    const laptop = await device()
    const a = await laptop.folder('A')
    await noteIn(laptop, 'n', a)
    drive.failNext(method, network(), { afterApply: true })
    expect((await laptop.sync()).status).toBe('offline')
    await laptop.expireBackoff()
    expect((await laptop.sync()).status).toBe('ok')
    expect([...drive.files.values()].filter((f) => f.appProperties?.[FOLDER_ID_KEY])).toHaveLength(1)
    expect(drive.tree('alice')).toEqual(['A/n.md'])
    expect(await laptop.queue()).toEqual([])
  })

  it('a note whose upload was interrupted and that was moved before the retry is adopted, not duplicated', async () => {
    const laptop = await device()
    const [a, b] = [await laptop.folder('A'), await laptop.folder('B')]
    const note = await noteIn(laptop, 'n', a)
    drive.failNext('createNoteFile', network(), { afterApply: true })
    await laptop.sync()
    await laptop.notes.move(note.id, b)
    expect((await laptop.sync()).status).toBe('ok')
    expect(drive.tree('alice')).toEqual(['B/n.md'])
    expect(drive.noteFiles('alice', { includeTrashed: true })).toHaveLength(1)
  })

  it('a lost response of a move is recognized on the next run', async () => {
    const laptop = await device()
    const { study, bible, notes } = await studies(laptop)
    await laptop.notes.move(notes[0].id, bible)
    await laptop.folders.move(bible, null)
    drive.failNext('updateFolder', network(), { afterApply: true })
    await laptop.sync()
    await laptop.expireBackoff()
    drive.failNext('updateNoteFile', network(), { afterApply: true })
    await laptop.sync()
    await settle(laptop)
    expect(drive.tree('alice')).toEqual(['Bíblia/Gênesis.md', 'Bíblia/Romanos.md', 'Bíblia/Teologia.md'])
    expect((await laptop.note(notes[0].id))!.folderId).toBe(bible)
    expect((await laptop.folders.get(bible))!.parentId).toBeNull()
    expect((await laptop.folders.get(study))!.deletedAt).toBeNull()
  })

  it('the app closed in the middle of an operation: it resumes', async () => {
    const laptop = await device()
    const a = await laptop.folder('A')
    await noteIn(laptop, 'n', a)
    await laptop.db.syncQueue.toCollection().modify({ status: 'processing' })
    expect((await laptop.sync()).status).toBe('ok')
    expect(drive.tree('alice')).toEqual(['A/n.md'])
  })

  it('losing authorization keeps folder operations untouched in the queue', async () => {
    const laptop = await device()
    const a = await laptop.folder('A')
    drive.failNext('createSubfolder', new AuthRequiredError('expired'))
    expect(await laptop.sync()).toMatchObject({ status: 'needs-auth', failed: 0 })
    expect(await laptop.queue()).toMatchObject([{ noteId: a, entity: 'folder', status: 'pending', retryCount: 0 }])
  })

  it('a folder lost from the queue (older window open at the same time) is queued again', async () => {
    const laptop = await device()
    await laptop.folder('A')
    await laptop.db.syncQueue.clear()
    await laptop.sync()
    expect(drive.subfolder('A')).toBeDefined()
  })

  it('a change made while the request is in flight is not lost', async () => {
    const laptop = await device()
    const a = await laptop.folder('A')
    drive.onCall = async (method) => {
      if (method !== 'createSubfolder') return
      drive.onCall = null
      await laptop.folders.rename(a, 'Depois')
    }
    await laptop.sync()
    expect(await laptop.folders.get(a)).toMatchObject({ name: 'Depois', syncStatus: 'pending' })
    await laptop.sync()
    expect(drive.subfolder('Depois')!.appProperties![FOLDER_ID_KEY]).toBe(a)
  })

  it("Drive's index lagging behind: nothing is taken as deleted or moved back", async () => {
    const laptop = await device()
    const { study, notes } = await studies(laptop)
    for (const f of drive.files.values()) if (f.appProperties?.[FOLDER_ID_KEY] || f.appProperties?.[NOTE_ID_KEY]) drive.lagging.add(f.id)
    await laptop.sync()
    expect(await laptop.tree()).toEqual(STUDIES)
    await laptop.notes.move(notes[1].id, study)
    await laptop.sync()
    await laptop.sync()
    expect(await laptop.note(notes[1].id)).toMatchObject({ folderId: study, deletedAt: null, syncStatus: 'synced' })
    expect(calls('createSubfolder')).toHaveLength(2)
  })
})

describe('two devices', () => {
  it('the whole structure appears on another device, with the same IDs', async () => {
    const [laptop, phone] = [await device(), await device()]
    const { study, bible } = await studies(laptop)
    await phone.sync()
    expect(await phone.tree()).toEqual(STUDIES)
    expect((await phone.folders.get(bible))!.parentId).toBe(study)
    expect(await phone.queue()).toEqual([])
  })

  it('renames and moves of folders and notes arrive, without downloading text or changing dates', async () => {
    const [laptop, phone] = [await device(), await device()]
    const { study, bible, notes } = await studies(laptop)
    await phone.sync()
    const downloads = calls('downloadContent').length
    const before = (await phone.note(notes[0].id))!
    await laptop.folders.rename(bible, 'Escrituras')
    await laptop.folders.move(bible, null)
    await laptop.notes.move(notes[0].id, bible)
    await laptop.sync()
    await phone.sync()
    expect(await phone.tree()).toEqual(['Escrituras /', 'Escrituras / Gênesis', 'Escrituras / Romanos', 'Escrituras / Teologia', 'Estudos /'])
    expect(await phone.note(notes[0].id)).toMatchObject({ updatedAt: before.updatedAt, content: before.content, syncStatus: 'synced' })
    expect(calls('downloadContent')).toHaveLength(downloads)
    expect((await phone.folders.get(study))!.deletedAt).toBeNull()
  })

  it('the same note moved to different folders on each: both end with one place', async () => {
    const [laptop, phone] = [await device(), await device()]
    const { study, bible, notes } = await studies(laptop)
    await phone.sync()
    await laptop.notes.move(notes[0].id, bible)
    await phone.notes.move(notes[0].id, null)
    await settle(laptop, phone)
    expect(await laptop.tree()).toEqual(await phone.tree())
    expect((await laptop.note(notes[0].id))!.folderId).toBeNull() // the last to sync wins
    expect((await laptop.note(notes[0].id))!.folderId).not.toBe(study)
    expect(drive.noteFiles('alice')).toHaveLength(3)
  })

  it('edited on one and moved on the other: both changes stay, no conflict', async () => {
    const [laptop, phone] = [await device(), await device()]
    const { bible, notes } = await studies(laptop)
    await phone.sync()
    await laptop.notes.move(notes[0].id, bible)
    await phone.notes.updateContent(notes[0].id, 'editado no celular')
    await settle(laptop, phone)
    for (const d of [laptop, phone]) {
      expect(await d.note(notes[0].id)).toMatchObject({ folderId: bible, content: 'editado no celular', conflict: null })
    }
  })

  it('moved here while its text changed there: the text comes and the move is sent', async () => {
    const [laptop, phone] = [await device(), await device()]
    const { notes } = await studies(laptop)
    await phone.sync()
    await laptop.notes.updateContent(notes[0].id, 'do notebook')
    await laptop.sync()
    await phone.notes.move(notes[0].id, null)
    await settle(phone, laptop)
    expect(await laptop.note(notes[0].id)).toMatchObject({ folderId: null, content: 'do notebook', conflict: null })
  })

  it('A into B on one and B into A on the other: no cycle, and both agree', async () => {
    const [laptop, phone] = [await device(), await device()]
    const [a, b] = [await laptop.folder('A'), await laptop.folder('B')]
    await noteIn(laptop, 'na', a)
    await noteIn(laptop, 'nb', b)
    await laptop.sync()
    await phone.sync()
    await laptop.folders.move(a, b)
    await phone.folders.move(b, a)
    await settle(laptop, phone)
    expect(await laptop.tree()).toEqual(['B /', 'B / A /', 'B / A / na', 'B / nb'])
    expect(await phone.tree()).toEqual(await laptop.tree())
  })

  it('folders with the same name created offline on both: both stay, one gets a number', async () => {
    const [laptop, phone] = [await device(), await device()]
    await noteIn(laptop, 'um', await laptop.folder('Estudos'))
    await noteIn(phone, 'dois', await phone.folder('Estudos'))
    await settle(laptop, phone)
    expect(await laptop.tree()).toEqual(['Estudos /', 'Estudos / um', 'Estudos 2 /', 'Estudos 2 / dois'])
    expect(await phone.tree()).toEqual(await laptop.tree())
  })

  it('a folder deleted on one device while the other adds a note and a subfolder to it: nothing is lost', async () => {
    const [laptop, phone] = [await device(), await device()]
    const { bible } = await studies(laptop)
    await phone.sync()
    await laptop.folders.remove(bible)
    const late = await noteIn(phone, 'Tardia', bible)
    const sub = await phone.folder('Nova', bible)
    await noteIn(phone, 'Na nova', sub)
    await phone.sync()
    await settle(laptop, phone)
    expect(await laptop.tree()).toEqual(['Estudos /', 'Estudos / Teologia', 'Gênesis', 'Nova /', 'Nova / Na nova', 'Romanos', 'Tardia'])
    expect(await phone.tree()).toEqual(await laptop.tree())
    expect((await phone.note(late.id))!.content).toBe('texto de Tardia')
    expect(drive.subfolder('Bíblia')).toBeUndefined()
  })

  it('the deletion arrives first at the device with pending work in that folder', async () => {
    const [laptop, phone] = [await device(), await device()]
    const { study } = await studies(laptop)
    await phone.sync()
    await laptop.folders.remove(study)
    await laptop.sync()
    await laptop.sync()
    await noteIn(phone, 'Offline', study)
    await noteIn(phone, 'Na sub', await phone.folder('Sub', study))
    await settle(phone, laptop)
    expect(await phone.tree()).toEqual(['Gênesis', 'Offline', 'Romanos', 'Sub /', 'Sub / Na sub', 'Teologia'])
    expect(await laptop.tree()).toEqual(await phone.tree())
  })

  it('a device that saw the note vanish (version without folders) gets it back', async () => {
    const [laptop, phone] = [await device(), await device()]
    const { notes } = await studies(laptop)
    await phone.sync()
    // What the previous version does when the file leaves the main folder.
    const known = (await phone.note(notes[1].id))!
    await phone.store.applyRemoteDeletion(known.id, known.localVersion, null)
    await phone.sync()
    expect(await phone.tree()).toEqual(STUDIES)
    expect(drive.noteFiles('alice')).toHaveLength(3)
  })
})

describe('deleting folders', () => {
  it('notes leave first, then folders are let go of from the inside out', async () => {
    const [laptop, phone] = [await device(), await device()]
    const { study, notes } = await studies(laptop)
    await phone.sync()
    const ids = notes.map((n) => drive.noteFile(n.id)!.id)
    const before = drive.calls.length
    await laptop.folders.remove(study)
    expect((await laptop.sync()).status).toBe('ok')
    const writes = drive.calls.slice(before).filter((c) => /^(update|create|move|release)/.test(c.method))
    expect(writes.map((c) => c.method)).toEqual(['updateNoteFile', 'updateNoteFile', 'updateNoteFile', 'releaseFolder', 'releaseFolder'])
    expect(writes.slice(3).map((c) => drive.files.get(c.args[0] as string)!.name)).toEqual(['Bíblia', 'Estudos'])
    expect(drive.tree('alice')).toEqual(['Gênesis.md', 'Romanos.md', 'Teologia.md'])
    expect(notes.map((n) => drive.noteFile(n.id)!.id)).toEqual(ids)
    expect(await laptop.queue()).toEqual([])
    await phone.sync()
    expect(await phone.tree()).toEqual(['Gênesis', 'Romanos', 'Teologia'])
    for (const n of notes) expect((await phone.note(n.id))!.content).toBe(n.content)
  })

  it('the network fails at every step in turn: no folder is removed with a note inside, and it ends', async () => {
    for (let step = 0; step < 16; step++) {
      drive = new FakeDrive()
      alice = drive.addUser('alice')
      const laptop = await device()
      const { study, notes } = await studies(laptop)
      await laptop.folders.remove(study)
      let writes = 0
      drive.onCall = (method) => {
        if (!/^(update|list|release|find)/.test(method)) return
        if (writes++ === step) throw network()
      }
      await laptop.sync()
      drive.onCall = null
      expect(drive.noteFiles('alice'), `step ${step}`).toHaveLength(3)
      await settle(laptop)
      expect(drive.tree('alice')).toEqual(['Gênesis.md', 'Romanos.md', 'Teologia.md'])
      for (const n of notes) expect(await laptop.note(n.id)).toMatchObject({ content: n.content, deletedAt: null, folderId: null })
      expect(drive.subfolder('Estudos')).toBeUndefined()
      expect(drive.subfolder('Bíblia')).toBeUndefined()
    }
  }, 60_000)

  it('a note that cannot leave keeps its folder alive in Drive', async () => {
    const laptop = await device()
    const { study, notes } = await studies(laptop)
    await laptop.folders.remove(study)
    drive.failNext('updateNoteFile', new DriveApiError('permission', 403, 'no'))
    const result = await laptop.sync()
    expect(result.failed).toBe(1)
    expect(result.retryAt).not.toBeNull()
    expect(drive.noteFiles('alice')).toHaveLength(3)
    expect(drive.subfolder('Estudos')).toBeDefined()
    await settle(laptop)
    expect(drive.subfolder('Estudos')).toBeUndefined()
    expect(drive.noteFiles('alice')).toHaveLength(notes.length)
  })

  it('a note that arrives between the check and the moment the folder is let go of comes to the root', async () => {
    const [laptop, phone] = [await device(), await device()]
    const a = await laptop.folder('A')
    const note = await noteIn(laptop, 'n')
    await laptop.sync()
    await phone.sync()
    await laptop.folders.remove(a)
    drive.onCall = (method) => {
      if (method !== 'releaseFolder') return
      drive.onCall = null
      drive.userMove(drive.noteFile(note.id)!.id, drive.subfolder('A')!.id) // the other device, at that very moment
    }
    await laptop.sync()
    expect(drive.noteFile(note.id)).toBeDefined() // in the leftover folder, never in the trash
    await settle(laptop, phone)
    expect(drive.tree('alice')).toEqual(['n.md'])
    expect(drive.subfolder('A')).toBeUndefined()
    for (const d of [laptop, phone]) expect(await d.tree()).toEqual(['n'])
  })

  it('a folder created and deleted without ever being online leaves nothing in Drive', async () => {
    const laptop = await device()
    await laptop.folders.remove(await laptop.folder('A'))
    await settle(laptop)
    expect(calls('createSubfolder')).toHaveLength(0)
  })

  it('a note in conflict inside a deleted folder is not lost, and the folder waits for the decision', async () => {
    const [laptop, phone] = [await device(), await device()]
    const { bible, notes } = await studies(laptop)
    await phone.sync()
    await phone.notes.updateContent(notes[1].id, 'celular')
    await phone.sync()
    await laptop.notes.updateContent(notes[1].id, 'notebook')
    await laptop.sync()
    expect((await laptop.note(notes[1].id))!.syncStatus).toBe('conflict')
    await laptop.folders.remove(bible)
    await laptop.sync()
    expect(drive.subfolder('Bíblia')).toBeDefined()
    const { createConflictResolver } = await import('./conflictResolution')
    await createConflictResolver(laptop.db, laptop.now).resolve(notes[1].id, { type: 'keep-remote' })
    await settle(laptop, phone)
    expect(await laptop.note(notes[1].id)).toMatchObject({ content: 'celular', folderId: null })
    expect(drive.subfolder('Bíblia')).toBeUndefined()
  })
})

describe('a deleted folder stays in Drive', () => {
  const FOLDER = 'application/vnd.google-apps.folder'
  const inDrive = (name: string) => [...drive.files.values()].find((f) => f.name === name)!
  const trashedFolders = () => [...drive.files.values()].filter((f) => f.mimeType === FOLDER && drive.isTrashed(f)).map((f) => f.name)

  it('files of other programs inside it, at any depth, are never sent to the trash, and it does not come back to the app', async () => {
    const [laptop, phone] = [await device(), await device()]
    const { study } = await studies(laptop)
    await phone.sync()
    const deep = drive.addUserFile('alice', { name: 'contrato.pdf', parents: [drive.subfolder('Bíblia')!.id] })
    const top = drive.addUserFile('alice', { name: 'foto.jpg', parents: [drive.subfolder('Estudos')!.id] })
    const byHand = drive.addUserFile('alice', { name: 'Minha', mimeType: FOLDER, parents: [drive.subfolder('Estudos')!.id] })
    const inside = drive.addUserFile('alice', { name: 'dentro.txt', parents: [byHand.id] })
    const place = drive.subfolder('Bíblia')!.parents
    await laptop.folders.remove(study)
    await settle(laptop, phone, laptop)
    for (const file of [deep, top, byHand, inside]) expect(drive.isTrashed(drive.files.get(file.id)!), file.name).toBe(false)
    expect(trashedFolders()).toEqual([])
    expect(inDrive('Bíblia').parents).toEqual(place)
    expect([inDrive('Estudos'), inDrive('Bíblia')].every(isReleased)).toBe(true)
    for (const d of [laptop, phone]) expect(await d.tree()).toEqual(['Gênesis', 'Romanos', 'Teologia'])
    const newcomer = await device()
    await settle(newcomer)
    expect(await newcomer.tree()).toEqual(['Gênesis', 'Romanos', 'Teologia'])
  })

  it.each(['listChildren', 'findSubfolders', 'releaseFolder', 'getFile'] as const)('when %s fails nothing is removed or lost, and it is tried again', async (method) => {
    const laptop = await device()
    const { study } = await studies(laptop)
    const pdf = drive.addUserFile('alice', { name: 'x.pdf', parents: [drive.subfolder('Bíblia')!.id] })
    await laptop.folders.remove(study)
    drive.failNext(method, new DriveApiError('server', 0, 'Listagem incompleta do Google Drive'))
    expect((await laptop.sync()).status).toBe('error')
    expect(trashedFolders()).toEqual([])
    expect((await laptop.queue()).length).toBeGreaterThan(0)
    await settle(laptop)
    expect(drive.isTrashed(drive.files.get(pdf.id)!)).toBe(false)
    expect(drive.tree('alice')).toEqual(['Gênesis.md', 'Romanos.md', 'Teologia.md'])
  })

  it('a lost answer after letting go is recognized on the next run', async () => {
    const laptop = await device()
    const a = await laptop.folder('A')
    await laptop.sync()
    await laptop.folders.remove(a)
    drive.failNext('releaseFolder', network(), { afterApply: true })
    await laptop.sync()
    await settle(laptop)
    expect(calls('releaseFolder')).toHaveLength(1)
    expect(await laptop.tree()).toEqual([])
  })

  it('a note that listings do not show yet is not lost: it comes to the root', async () => {
    const [laptop, phone] = [await device(), await device()]
    const a = await laptop.folder('A')
    await laptop.sync()
    await phone.sync()
    const note = await noteIn(phone, 'nova', a)
    await phone.sync()
    drive.lagging.add(drive.noteFile(note.id)!.id)
    await laptop.folders.remove(a)
    await settle(laptop) // for this device the folder looked empty
    expect(isReleased(inDrive('A'))).toBe(true)
    drive.lagging.clear()
    await settle(laptop, phone)
    expect(drive.tree('alice')).toEqual(['nova.md'])
    expect(drive.noteFile(note.id)!.parents).toEqual([root().id])
    for (const d of [laptop, phone]) expect(await d.tree()).toEqual(['nova'])
  })

  it('a subfolder that arrives at that very moment comes to the root, with its notes', async () => {
    const [laptop, phone] = [await device(), await device()]
    const a = await laptop.folder('A')
    const b = await laptop.folder('B')
    await noteIn(laptop, 'n', b)
    await laptop.sync()
    await phone.sync()
    await laptop.folders.remove(a)
    drive.onCall = (method) => {
      if (method !== 'releaseFolder') return
      drive.onCall = null
      drive.userMove(drive.subfolder('B')!.id, drive.subfolder('A')!.id)
    }
    await settle(laptop, phone)
    expect(drive.subfolder('B')!.parents).toEqual([root().id])
    for (const d of [laptop, phone]) expect(await d.tree()).toEqual(['B /', 'B / n'])
  })

  it('a folder let go of by another device between the pull and the push is not taken for a deleted note', async () => {
    const [laptop, phone] = [await device(), await device()]
    const { bible, notes } = await studies(laptop)
    await phone.sync()
    await phone.notes.updateContent(notes[1].id, 'editada')
    const fileId = drive.noteFile(notes[1].id)!.id
    drive.onCall = async (method) => {
      if (method !== 'getFile' || drive.count('listFolderFiles') === 0 || drive.calls.at(-1)!.args[0] !== fileId) return
      drive.onCall = null
      const folder = drive.files.get(drive.subfolder('Bíblia')!.id)!
      folder.appProperties = { ...folder.appProperties, drivepad: 'released' }
      folder.version = String(Number(folder.version) + 1)
    }
    expect(await phone.sync()).toMatchObject({ conflicts: 0 })
    expect(drive.onCall).toBeNull()
    await settle(phone, laptop)
    expect(await phone.folders.get(bible)).toMatchObject({ deletedAt: expect.any(Number) })
    for (const d of [phone, laptop]) {
      expect(await d.note(notes[1].id)).toMatchObject({ content: 'editada', folderId: null, deletedAt: null, conflict: null })
      expect(await d.note(notes[2].id)).toMatchObject({ folderId: null, deletedAt: null })
    }
  })

  it('a note in a folder already let go of, that listings do not show yet, is not taken for a deleted note', async () => {
    const [laptop, phone] = [await device(), await device()]
    const note = await noteIn(laptop, 'n')
    await laptop.sync()
    await phone.sync()
    await phone.notes.move(note.id, await phone.folder('Nova'))
    await phone.sync()
    const folder = drive.files.get(drive.subfolder('Nova')!.id)!
    folder.appProperties = { ...folder.appProperties, drivepad: 'released' }
    drive.lagging.add(folder.id)
    await laptop.sync()
    expect((await laptop.note(note.id))!.deletedAt).toBeNull()
    drive.lagging.clear()
    await settle(laptop, phone)
    expect(drive.noteFile(note.id)!.parents).toEqual([root().id])
    for (const d of [laptop, phone]) expect(await d.tree()).toEqual(['n'])
  })

  it('the user removes the leftover in Drive while a note is still there: the note is saved', async () => {
    const laptop = await device()
    const a = await laptop.folder('A')
    const note = await noteIn(laptop, 'n')
    await laptop.sync()
    await laptop.folders.remove(a)
    await laptop.sync()
    drive.userMove(drive.noteFile(note.id)!.id, inDrive('A').id)
    drive.userTrash(inDrive('A').id)
    await settle(laptop)
    expect(drive.tree('alice')).toEqual(['n.md'])
    expect(await laptop.tree()).toEqual(['n'])
  })

  it('a new folder with the same name is another folder', async () => {
    const laptop = await device()
    await laptop.folders.remove(await studies(laptop).then((s) => s.study))
    await laptop.sync()
    const again = await laptop.folder('Estudos')
    await noteIn(laptop, 'x', again)
    await settle(laptop)
    expect(await laptop.tree()).toEqual(['Estudos /', 'Estudos / x', 'Gênesis', 'Romanos', 'Teologia'])
    expect([...drive.files.values()].filter((f) => f.name === 'Estudos')).toHaveLength(2)
  })
})

describe('changes made directly in Google Drive', () => {
  it('folders renamed and moved, notes moved between folders', async () => {
    const laptop = await device()
    const { notes } = await studies(laptop)
    drive.userEdit(drive.subfolder('Bíblia')!.id, { name: 'Escrituras/AT' })
    drive.userMove(drive.subfolder('Escrituras/AT')!.id, root().id)
    drive.userMove(drive.noteFile(notes[0].id)!.id, root().id)
    await laptop.sync()
    expect(await laptop.tree()).toEqual(['Escrituras AT /', 'Escrituras AT / Gênesis', 'Escrituras AT / Romanos', 'Estudos /', 'Teologia'])
    // Drive's own name is not "corrected".
    await laptop.sync()
    expect(drive.subfolder('Escrituras/AT')).toBeDefined()
  })

  it('a folder sent to the trash with notes inside: the notes come to the root, the folder goes', async () => {
    const [laptop, phone] = [await device(), await device()]
    const { notes } = await studies(laptop)
    await phone.sync()
    await phone.notes.updateContent(notes[1].id, 'edição pendente')
    drive.userTrash(drive.subfolder('Estudos')!.id)
    await settle(laptop, phone)
    for (const d of [laptop, phone]) expect(await d.tree()).toEqual(['Gênesis', 'Romanos', 'Teologia'])
    expect(drive.tree('alice')).toEqual(['Gênesis.md', 'Romanos.md', 'Teologia.md'])
    expect(drive.noteFile(notes[1].id)!.content).toBe('edição pendente')
    expect(drive.subfolder('Estudos')).toBeUndefined()
  })

  it('a note trashed on its own inside a folder is still a deletion, even if the folder is trashed later', async () => {
    const laptop = await device()
    const { notes } = await studies(laptop)
    drive.userTrash(drive.noteFile(notes[1].id)!.id)
    drive.userTrash(drive.subfolder('Estudos')!.id)
    await settle(laptop)
    expect(await laptop.tree()).toEqual(['Romanos', 'Teologia'])
    expect(await laptop.revisions(notes[1].id)).toMatchObject([{ reason: 'deleted-remotely' }])
  })

  it('an empty folder in the trash, or deleted forever, disappears here', async () => {
    const laptop = await device()
    await laptop.folder('A')
    await laptop.folder('B')
    await laptop.sync()
    drive.userTrash(drive.subfolder('A')!.id)
    drive.userDeleteForever(drive.subfolder('B')!.id)
    await settle(laptop)
    expect(await laptop.tree()).toEqual([])
  })

  it('a folder restored from the trash comes back', async () => {
    const laptop = await device()
    const a = await laptop.folder('A')
    await laptop.sync()
    const driveId = drive.subfolder('A')!.id
    drive.userTrash(driveId)
    await laptop.sync()
    drive.files.get(driveId)!.trashed = false
    drive.userEdit(driveId, {})
    await laptop.sync()
    expect(await laptop.folders.get(a)).toMatchObject({ deletedAt: null, name: 'A' })
  })

  it('a folder made by hand is invisible to the app: a note put there counts as moved out, with a copy kept', async () => {
    const laptop = await device()
    const note = await noteIn(laptop, 'n')
    await laptop.sync()
    const byHand = drive.addUserFile('alice', { name: 'Minha', mimeType: 'application/vnd.google-apps.folder', parents: [root().id] })
    const fileId = drive.noteFile(note.id)!.id
    drive.userMove(fileId, byHand.id)
    await laptop.sync()
    expect((await laptop.note(note.id))!.deletedAt).not.toBeNull()
    expect(await laptop.revisions(note.id)).toHaveLength(1)
    expect(drive.files.get(fileId)!.trashed).toBe(false)
    drive.userMove(fileId, root().id)
    await laptop.sync()
    expect((await laptop.note(note.id))!.deletedAt).toBeNull()
  })

  it('the DrivePad folder itself deleted: the structure is created again, without losing anything', async () => {
    const laptop = await device()
    await studies(laptop)
    drive.userTrash(root().id)
    await settle(laptop)
    expect(await laptop.tree()).toEqual(STUDIES)
    expect(drive.tree('alice')).toEqual(['Estudos/Bíblia/Gênesis.md', 'Estudos/Bíblia/Romanos.md', 'Estudos/Teologia.md'])
  })
})

describe('accounts', () => {
  it("folders of one account are never sent to, or changed by, another's", async () => {
    const bob = drive.addUser('bob')
    const laptop = await device()
    await studies(laptop)
    await laptop.signIn(bob)
    await laptop.folders.rename((await laptop.folders.listActive()).find((f) => f.name === 'Estudos')!.id, 'Renomeada')
    await laptop.folder('Do Bob')
    await laptop.sync()
    const bobs = [...drive.files.values()].filter((f) => f.ownerId === 'bob' && f.appProperties?.[FOLDER_ID_KEY])
    expect(bobs.map((f) => f.name)).toEqual(['Do Bob'])
    expect(drive.subfolder('Estudos')).toBeDefined()
    await laptop.signIn(alice)
    await laptop.sync()
    expect(drive.subfolder('Renomeada')).toBeDefined()
    expect((await laptop.folders.listActive()).map((f) => f.name).sort()).toEqual(['Bíblia', 'Do Bob', 'Renomeada'])
  })
})

/** Random changes on three devices, with failures: whatever happens, they converge and no note is lost. */
it.each([1, 2, 3, 4, 5, 6])('random changes converge (seed %i)', async (seed) => {
  let state = seed * 7919
  const random = (n: number) => (state = (state * 48271) % 2147483647) % n
  const all = [await device(), await device(), await device()]
  const texts = new Map<string, string>()
  const external: string[] = []
  for (let i = 0; i < 60; i++) {
    const inDrive = [...drive.files.values()].filter((f) => f.appProperties?.[FOLDER_ID_KEY])
    if (inDrive.length && !random(5)) external.push(drive.addUserFile('alice', { name: `x${i}.pdf`, parents: [inDrive[random(inDrive.length)].id] }).id)
    const d = all[random(3)]
    const live = await d.folders.listActive()
    const notes = await d.notes.listActive()
    const folder = live.length ? live[random(live.length)].id : null
    const target = live.length && random(4) ? live[random(live.length)].id : null
    const action = random(8)
    if (action === 0) await d.folders.create({ name: `P${random(4)}`, parentId: target, accountId: 'alice' })
    else if (action === 1 && folder) await d.folders.move(folder, target)
    else if (action === 2 && folder) await d.folders.rename(folder, `R${random(5)}`)
    else if (action === 3 && folder && random(2)) await d.folders.remove(folder)
    else if (action === 4) texts.set((await noteIn(d, `n${i}`, target)).id, `texto de n${i}`)
    else if (action === 5 && notes.length) await d.notes.move(notes[random(notes.length)].id, target)
    else {
      if (random(3) === 0) drive.failNext((['updateFolder', 'updateNoteFile', 'createSubfolder', 'createNoteFile', 'releaseFolder', 'listChildren'] as const)[random(6)], network(), { afterApply: random(2) === 0 })
      await d.expireBackoff()
      await d.sync()
    }
  }
  // The failures that were not used up must not disturb the end.
  for (let i = 0; i < 8; i++) {
    for (const d of all) {
      await d.expireBackoff()
      await d.sync()
    }
  }
  await settle(...all)
  const [first, ...rest] = await Promise.all(all.map((d) => d.tree()))
  for (const other of rest) expect(other).toEqual(first)
  for (const [id, content] of texts) {
    for (const d of all) expect(await d.note(id)).toMatchObject({ content, deletedAt: null, conflict: null })
  }
  expect(drive.noteFiles('alice')).toHaveLength(texts.size)
  // Whatever was deleted along the way, nothing that is not DrivePad's was touched, nor any folder trashed.
  expect(external.length).toBeGreaterThan(0)
  for (const id of external) expect(drive.isTrashed(drive.files.get(id)!)).toBe(false)
  // Drive shows the same hierarchy.
  const notesHere = first.filter((line) => !line.endsWith(' /')).map((line) => `${line.replaceAll(' / ', '/')}.md`)
  expect(drive.tree('alice')).toEqual(notesHere.sort())
}, 60_000)
