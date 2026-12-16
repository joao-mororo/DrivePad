import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NOTE_ID_KEY } from '@/services/google/driveClient'
import { AuthRequiredError, DriveApiError } from '@/services/google/driveErrors'
import { FakeDrive } from '@/test/fakeDrive'
import { createDevice, type Device } from '@/test/syncHarness'
import type { DriveUser } from '@/types/google'

let drive: FakeDrive
let alice: DriveUser
let bob: DriveUser
const devices: Device[] = []
const device = async (user: DriveUser | null) => {
  const d = await createDevice(drive, user)
  devices.push(d)
  return d
}

beforeEach(() => {
  drive = new FakeDrive()
  alice = drive.addUser('alice')
  bob = drive.addUser('bob')
})
afterEach(async () => {
  await Promise.all(devices.splice(0).map((d) => d.close()))
})

describe('account switch and isolation', () => {
  it("switching accounts never sends one account's notes to the other", async () => {
    const laptop = await device(alice)
    const aliceNote = await laptop.notes.create({ title: 'Da Alice', content: 'a', accountId: 'alice' })
    await laptop.sync()

    await laptop.signIn(bob)
    await laptop.notes.updateContent(aliceNote.id, 'editado com o Bob conectado')
    const bobNote = await laptop.notes.create({ title: 'Do Bob', content: 'b', accountId: 'bob' })
    await laptop.sync()

    expect(drive.noteFiles('bob').map((f) => f.appProperties?.[NOTE_ID_KEY])).toEqual([bobNote.id])
    expect(drive.noteFile(aliceNote.id)?.content).toBe('a') // Alice's file untouched
    expect(await laptop.note(aliceNote.id)).toMatchObject({ accountId: 'alice', syncStatus: 'pending' })

    // Back to Alice: her pending edit goes to her folder, no migration happened.
    await laptop.signIn(alice)
    await laptop.sync()
    expect(drive.noteFile(aliceNote.id)?.content).toBe('editado com o Bob conectado')
    expect(drive.noteFiles('alice')).toHaveLength(1)
    expect((await laptop.note(bobNote.id))?.accountId).toBe('bob')
  })

  it("downloads only the connected account's files, linked to that account", async () => {
    const aliceDevice = await device(alice)
    await aliceDevice.notes.create({ title: 'Segredo da Alice', content: 's', accountId: 'alice' })
    await aliceDevice.sync()

    const bobDevice = await device(bob)
    await bobDevice.sync()
    expect(await bobDevice.notes.listActive()).toEqual([])
  })

  it("ignores a file in B's folder that claims the ID of A's note", async () => {
    const laptop = await device(alice)
    const aliceNote = await laptop.notes.create({ content: 'original da Alice', accountId: 'alice' })
    await laptop.sync()
    await laptop.signIn(bob)
    await laptop.sync() // creates Bob's folder
    const [bobFolder] = drive.appFolders('bob')
    const impostor = drive.addAppFile('bob', {
      name: 'Impostor.txt',
      parents: [bobFolder.id],
      content: 'rascunho',
      appProperties: { [NOTE_ID_KEY]: aliceNote.id },
    })
    // Give it a history so it cannot coincide with the base of Alice's note.
    drive.userEdit(impostor.id, { content: 'conteúdo do Bob' })
    drive.userEdit(impostor.id, { name: 'Impostor 2.txt' })

    await laptop.sync()
    expect(drive.files.get(impostor.id)?.content).toBe('conteúdo do Bob')
    expect(await laptop.note(aliceNote.id)).toMatchObject({ accountId: 'alice', content: 'original da Alice' })
  })

  it('a disconnected account keeps its notes linked and editable locally', async () => {
    const laptop = await device(alice)
    const note = await laptop.notes.create({ content: 'x', accountId: 'alice' })
    await laptop.sync()
    await laptop.accounts.disconnect('alice')
    await laptop.notes.updateContent(note.id, 'offline e desconectado')
    expect(await laptop.note(note.id)).toMatchObject({ accountId: 'alice', content: 'offline e desconectado' })
    expect(drive.noteFile(note.id)?.content).toBe('x')
  })
})

describe('authentication', () => {
  it('stops with needs-auth when the token expires and resumes after re-authorization', async () => {
    const laptop = await device(alice)
    const note = await laptop.notes.create({ content: 'antes', accountId: 'alice' })
    await laptop.sync()
    await laptop.notes.updateContent(note.id, 'depois')

    laptop.auth.expire()
    expect(await laptop.sync()).toMatchObject({ status: 'needs-auth' })
    expect(await laptop.queue()).toMatchObject([{ status: 'pending', noteId: note.id }])

    laptop.auth.restore(alice)
    expect(await laptop.sync()).toMatchObject({ status: 'ok', uploaded: 1 })
    expect(drive.noteFile(note.id)?.content).toBe('depois')
  })

  it('a 401 in the middle of the push keeps the operation queued, not failed', async () => {
    const laptop = await device(alice)
    const note = await laptop.notes.create({ content: 'x', accountId: 'alice' })
    drive.failNext('createNoteFile', new DriveApiError('auth', 401, 'Invalid Credentials'))
    expect(await laptop.sync()).toMatchObject({ status: 'needs-auth' })
    const [item] = await laptop.queue()
    expect(item).toMatchObject({ noteId: note.id, status: 'pending' })
    expect(await laptop.sync()).toMatchObject({ status: 'ok', uploaded: 1 }) // no backoff to wait
  })
})

describe('files changed outside DrivePad', () => {
  async function synced(content = 'texto') {
    const laptop = await device(alice)
    const note = await laptop.notes.create({ title: 'Nota', content, accountId: 'alice' })
    await laptop.sync()
    return { laptop, note, file: drive.noteFile(note.id)! }
  }

  it('trashed in Drive → local tombstone plus a recovery copy', async () => {
    const { laptop, note, file } = await synced('guardar')
    drive.userTrash(file.id)
    expect(await laptop.sync()).toMatchObject({ deleted: 1 })
    expect((await laptop.note(note.id))?.deletedAt).not.toBeNull()
    expect(await laptop.revisions(note.id)).toMatchObject([{ content: 'guardar', reason: 'deleted-remotely' }])
  })

  it('deleted forever in Drive → local tombstone', async () => {
    const { laptop, note, file } = await synced()
    drive.userDeleteForever(file.id)
    await laptop.sync()
    expect((await laptop.note(note.id))?.deletedAt).not.toBeNull()
    expect(await laptop.queue()).toEqual([])
  })

  it('moved out of the folder → treated as removed, and never modified there', async () => {
    const { laptop, note, file } = await synced()
    drive.userMove(file.id, 'someOtherFolder1')
    await laptop.notes.updateContent(note.id, 'mudei')
    expect(await laptop.sync()).toMatchObject({ conflicts: 1 })
    expect(drive.files.get(file.id)?.content).toBe('texto')
    expect((await laptop.note(note.id))?.conflict?.kind).toBe('deleted-remotely')
  })

  it('edited in Drive (another app) → downloaded', async () => {
    const { laptop, note, file } = await synced()
    drive.userEdit(file.id, { content: 'editado pela web' })
    expect(await laptop.sync()).toMatchObject({ downloaded: 1 })
    expect((await laptop.note(note.id))?.content).toBe('editado pela web')
  })
})

describe('DrivePad folder problems', () => {
  it('folder deleted by the user: a new folder is created and every live note is re-uploaded', async () => {
    const laptop = await device(alice)
    const keep = await laptop.notes.create({ title: 'Manter', content: 'k', accountId: 'alice' })
    const gone = await laptop.notes.create({ title: 'Apagada', content: 'g', accountId: 'alice' })
    await laptop.notes.remove(gone.id)
    await laptop.sync()
    const [oldFolder] = drive.appFolders('alice')
    drive.userTrash(oldFolder.id)

    expect(await laptop.sync()).toMatchObject({ status: 'ok', deleted: 0 })
    const [newFolder] = drive.appFolders('alice')
    expect(newFolder.id).not.toBe(oldFolder.id)
    expect(drive.noteFile(keep.id)).toMatchObject({ parents: [newFolder.id], content: 'k' })
    expect((await laptop.note(keep.id))?.deletedAt).toBeNull() // not mistaken for a mass deletion
    expect(drive.noteFile(gone.id)).toBeUndefined()
  })

  it('folder renamed or moved: keeps working by ID', async () => {
    const laptop = await device(alice)
    const note = await laptop.notes.create({ content: 'a', accountId: 'alice' })
    await laptop.sync()
    const [folder] = drive.appFolders('alice')
    drive.userEdit(folder.id, { name: 'Minhas notas' })
    drive.userMove(folder.id, 'someParentFolder')
    await laptop.notes.updateContent(note.id, 'b')
    expect(await laptop.sync()).toMatchObject({ status: 'ok', uploaded: 1 })
    expect(drive.appFolders('alice')).toHaveLength(1)
    expect(drive.noteFile(note.id)?.content).toBe('b')
  })

  it('duplicate folders: notes in the extra folder are moved into the canonical one', async () => {
    const laptop = await device(alice)
    await laptop.sync() // creates the canonical folder
    const [canonical] = drive.appFolders('alice')
    // A second DrivePad folder (from a creation race) that already holds a note.
    const api = drive.client(async () => 'token:alice')
    const duplicate = await api.createAppFolder()
    const strayId = crypto.randomUUID()
    drive.addAppFile('alice', {
      name: 'Perdida.txt',
      parents: [duplicate.id],
      content: 'estava na pasta duplicada',
      appProperties: { [NOTE_ID_KEY]: strayId },
    })

    await laptop.sync()
    expect(drive.noteFiles('alice').every((f) => f.parents.includes(canonical.id))).toBe(true)
    expect(drive.files.get(duplicate.id)).toMatchObject({ trashed: false, appProperties: { drivepad: 'released' } })
    expect(await laptop.note(strayId)).toMatchObject({ content: 'estava na pasta duplicada', accountId: 'alice' })
  })

  it('a network failure while checking the folder keeps everything queued', async () => {
    const laptop = await device(alice)
    await laptop.notes.create({ content: 'x', accountId: 'alice' })
    drive.failNext('findAppFolders', new DriveApiError('network', 0, 'offline'))
    expect(await laptop.sync()).toMatchObject({ status: 'offline' })
    expect(await laptop.queue()).toMatchObject([{ status: 'pending', retryCount: 0 }])
  })

  it('a download interrupted mid-way changes nothing locally and is retried', async () => {
    const laptop = await device(alice)
    const phone = await device(alice)
    const note = await laptop.notes.create({ content: 'v1', accountId: 'alice' })
    await laptop.sync()
    await phone.sync()
    await laptop.notes.updateContent(note.id, 'v2')
    await laptop.sync()

    drive.failNext('downloadContent', new DriveApiError('network', 0, 'reset'))
    expect(await phone.sync()).toMatchObject({ status: 'offline' })
    expect(await phone.note(note.id)).toMatchObject({ content: 'v1', syncStatus: 'synced' })
    expect(await phone.sync()).toMatchObject({ status: 'ok', downloaded: 1 })
    expect((await phone.note(note.id))?.content).toBe('v2')
  })
})

describe('authorization loss never loses, duplicates or penalizes queued work', () => {
  const creates = (noteId: string) => drive.calls.filter((c) => c.method === 'createNoteFile' && c.args[1] === noteId)

  it('an auth loss gives the attempt back: retryCount and schedule untouched', async () => {
    const laptop = await device(alice)
    const note = await laptop.notes.create({ content: 'x', accountId: 'alice' })
    drive.failNext('createNoteFile', new AuthRequiredError('expired'))
    expect(await laptop.sync()).toMatchObject({ status: 'needs-auth', authReason: 'expired', failed: 0, retryAt: null })
    const [item] = await laptop.queue()
    expect(item).toMatchObject({ noteId: note.id, status: 'pending', retryCount: 0, lastError: 'Autorização necessária' })
  })

  it('an item that already failed keeps its own retry count across an auth loss', async () => {
    const laptop = await device(alice)
    await laptop.notes.create({ content: 'x', accountId: 'alice' })
    drive.failNext('createNoteFile', new DriveApiError('server', 503, 'backendError'))
    expect(await laptop.sync()).toMatchObject({ status: 'error', failed: 1 })
    expect((await laptop.queue())[0]).toMatchObject({ status: 'failed', retryCount: 1 })

    await laptop.expireBackoff()
    drive.failNext('createNoteFile', new DriveApiError('auth', 401, 'Invalid Credentials', 'authError', 'rejected'))
    expect(await laptop.sync()).toMatchObject({ status: 'needs-auth', authReason: 'rejected' })
    expect((await laptop.queue())[0]).toMatchObject({ status: 'pending', retryCount: 1 })
  })

  it('token expiring in the middle of the queue: after renewal every note is sent exactly once', async () => {
    const laptop = await device(alice)
    const notes = []
    for (let i = 0; i < 4; i++) notes.push(await laptop.notes.create({ title: `N${i}`, content: `c${i}`, accountId: 'alice' }))
    let sent = 0
    drive.onCall = (method) => {
      if (method === 'createNoteFile' && ++sent === 2) laptop.auth.expire() // the 2nd upload goes through, then the token is gone
    }
    expect(await laptop.sync()).toMatchObject({ status: 'needs-auth' })
    drive.onCall = null
    const waiting = await laptop.queue()
    expect(waiting).toHaveLength(2)
    expect(waiting.every((i) => i.status === 'pending' && i.retryCount === 0)).toBe(true)

    laptop.auth.restore(alice)
    expect(await laptop.sync()).toMatchObject({ status: 'ok', uploaded: 2 })
    expect(await laptop.queue()).toEqual([])
    for (const note of notes) {
      expect(creates(note.id)).toHaveLength(1)
      expect(drive.noteFile(note.id)?.content).toBe(note.content)
    }
    expect([...drive.files.values()].filter((f) => f.appProperties?.[NOTE_ID_KEY] && !f.trashed)).toHaveLength(4)
  })

  it('a network failure is offline (retried later), never an authorization request', async () => {
    const laptop = await device(alice)
    await laptop.notes.create({ content: 'x', accountId: 'alice' })
    drive.failNext('createNoteFile', new DriveApiError('network', 0, 'Failed to fetch'))
    const result = await laptop.sync()
    expect(result).toMatchObject({ status: 'offline', failed: 1 })
    expect(result.authReason).toBeUndefined()
    expect((await laptop.queue())[0]).toMatchObject({ status: 'failed' })
  })

  it('a 403 permission error fails that operation only, without asking for authorization', async () => {
    const laptop = await device(alice)
    const a = await laptop.notes.create({ title: 'A', content: 'a', accountId: 'alice' })
    const b = await laptop.notes.create({ title: 'B', content: 'b', accountId: 'alice' })
    drive.failNext('createNoteFile', new DriveApiError('permission', 403, 'no', 'insufficientFilePermissions'))
    const result = await laptop.sync()
    expect(result).toMatchObject({ status: 'error', failed: 1, uploaded: 1 })
    expect(result.status).not.toBe('needs-auth')
    const sentOne = [a, b].filter((n) => drive.noteFile(n.id))
    expect(sentOne).toHaveLength(1)
    expect(await laptop.queue()).toHaveLength(1)
  })

  it('Drive storage full stops the run for later, keeps every operation, no authorization request', async () => {
    const laptop = await device(alice)
    await laptop.notes.create({ title: 'A', content: 'a', accountId: 'alice' })
    await laptop.notes.create({ title: 'B', content: 'b', accountId: 'alice' })
    drive.failNext('createNoteFile', new DriveApiError('storage-quota', 403, 'full', 'storageQuotaExceeded'))
    const result = await laptop.sync()
    expect(result).toMatchObject({ status: 'error', message: 'O armazenamento do Google Drive está cheio.' })
    expect(result.retryAt).not.toBeNull()
    expect(await laptop.queue()).toHaveLength(2)
  })

  it('insufficient scope stops with needs-auth (scope) and keeps the operation pending', async () => {
    const laptop = await device(alice)
    const note = await laptop.notes.create({ content: 'x', accountId: 'alice' })
    drive.failNext('createNoteFile', new DriveApiError('scope', 403, 'insufficient scopes', 'insufficientPermissions'))
    expect(await laptop.sync()).toMatchObject({ status: 'needs-auth', authReason: 'scope', failed: 0 })
    expect((await laptop.queue())[0]).toMatchObject({ noteId: note.id, status: 'pending', retryCount: 0 })
  })

  it('a quota/rate limit never asks for authorization', async () => {
    const laptop = await device(alice)
    await laptop.notes.create({ content: 'x', accountId: 'alice' })
    drive.failNext('listFolderFiles', new DriveApiError('rate-limit', 403, 'limit', 'dailyLimitExceeded'))
    expect(await laptop.sync()).toMatchObject({ status: 'error', message: 'O Google Drive está indisponível no momento.' })
  })
})
