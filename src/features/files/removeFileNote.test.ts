import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DriveApiError } from '@/services/google/driveErrors'
import type { FileAccess } from '@/services/files/fileAccess'
import { createNotesRepository } from '@/services/storage/notesRepository'
import { FakeDrive } from '@/test/fakeDrive'
import { createDevice, type Device } from '@/test/syncHarness'
import { isFromFile, removalPoints } from './fileNoteRemoval'
import { openTextFiles, type GivenHandles } from './openFiles'

/**
 * Removing from DrivePad a note opened from a file of this computer. It is the deletion every note has (tombstone,
 * the copy in the DrivePad folder of Drive to its trash when synced, undo); the file on the computer is another
 * thing, and nothing here may touch it. The disk is a fake one (a map), and the file's handle records every method
 * anything calls on it: "untouched" is checked byte for byte, and as no call at all on the handle.
 */

interface DiskFile {
  bytes: Uint8Array
  lastModified: number
}
let disk: Map<string, DiskFile>
const ORIGINAL = '# Notas\n\nConteúdo original do arquivo.\n'
const fileAt = (path: string) => {
  const entry = disk.get(path)!
  return new File([entry.bytes as BlobPart], path.split('/').at(-1)!, { lastModified: entry.lastModified })
}
const pathOf = (h: FileSystemFileHandle) => (h as unknown as { path: string }).path
const access = {
  sameEntry: vi.fn(async (a: FileSystemFileHandle, b: FileSystemFileHandle) => pathOf(a) === pathOf(b)),
  read: vi.fn(async (h: FileSystemFileHandle) => fileAt(pathOf(h))),
  write: vi.fn(async (h: FileSystemFileHandle, text: string) => {
    disk.set(pathOf(h), { bytes: new TextEncoder().encode(text), lastModified: Date.now() })
  }),
  canWrite: vi.fn(async () => true),
} satisfies FileAccess

/** A handle whose every method (remove, move, createWritable, getFile, requestPermission…) is recorded and refused. */
function trackedHandle(path: string) {
  const calls: string[] = []
  const data: Record<string, unknown> = { kind: 'file', name: path.split('/').at(-1)!, path }
  const handle = new Proxy(data, {
    get(target, key) {
      if (typeof key === 'symbol' || key === 'then' || key in target) return typeof key === 'symbol' ? undefined : target[key]
      return (..._args: unknown[]) => {
        calls.push(key)
        return Promise.reject(new DOMException(`${key} is not allowed here`, 'NotAllowedError'))
      }
    },
  }) as unknown as FileSystemFileHandle
  return { handle, calls }
}

let given: Map<string, FileSystemFileHandle>
const handles: GivenHandles = {
  of: (noteId) => given.get(noteId),
  remember: (noteId, h) => void given.set(noteId, h),
  forget: (noteId) => void given.delete(noteId),
}

let drive: FakeDrive
let laptop: Device
let phone: Device
beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  disk = new Map()
  given = new Map()
  for (const spy of Object.values(access)) spy.mockClear()
  drive = new FakeDrive()
  const alice = drive.addUser('alice')
  laptop = await createDevice(drive, alice)
  phone = await createDevice(drive, alice)
})
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all([laptop.close(), phone.close()])
})

/** Opens a file of this computer in DrivePad, as the system's "Open with" does (with a handle). */
async function openFromComputer(path = 'C:/Users/ana/Documentos/notas.md') {
  disk.set(path, { bytes: new TextEncoder().encode(ORIGINAL), lastModified: 1_000 })
  const before = structuredClone(disk.get(path)!)
  const { handle, calls } = trackedHandle(path)
  const name = path.split('/').at(-1)!
  const { opened } = await openTextFiles([{ name, file: fileAt(path), handle }], { notes: laptop.notes, access, handles })
  expect(opened).toMatchObject([{ how: 'created' }])
  const noteId = opened[0].noteId
  expect(isFromFile(await laptop.note(noteId))).toBe(true)
  return {
    noteId,
    /** The file on the computer is exactly as it was, and nothing was asked of its handle or written through DrivePad. */
    expectUntouched() {
      expect(disk.get(path)).toEqual(before)
      expect(new TextDecoder().decode(disk.get(path)!.bytes)).toBe(ORIGINAL)
      expect(calls).toEqual([])
      expect(access.write).not.toHaveBeenCalled()
      expect(access.canWrite).not.toHaveBeenCalled()
    },
  }
}
/** Ties it to the Google account and sends it: from here it has a copy in the DrivePad folder of Drive. */
async function syncedCopy(noteId: string) {
  expect(await laptop.notes.linkToAccount([noteId], 'alice')).toBe(1)
  await laptop.sync()
  const copy = drive.noteFile(noteId)!
  expect(copy).toMatchObject({ trashed: false, content: ORIGINAL })
  return copy.id
}
const activeIds = async (device: Device) => (await device.notes.listActive()).map((n) => n.id)

describe('removing from DrivePad a note opened from a file', () => {
  it('1. a note only on this device: gone from DrivePad, the file on the computer untouched', async () => {
    const file = await openFromComputer()
    const note = (await laptop.note(file.noteId))!
    expect(note.accountId).toBeNull()
    expect(removalPoints(note)).toEqual([
      'A anotação será removida do DrivePad.',
      'Ela não tem cópia no Google Drive.',
      'O arquivo original no computador permanecerá intacto.',
    ])

    expect(await laptop.notes.remove(file.noteId)).toBe(true)
    expect(await activeIds(laptop)).not.toContain(file.noteId)
    await laptop.sync()
    expect(drive.count('createNoteFile') + drive.count('updateNoteFile')).toBe(0) // there was nothing of it in Drive
    expect(await laptop.queue()).toEqual([])
    file.expectUntouched()
  })

  it('2. a synced note: its copy in the DrivePad folder of Drive goes to the trash, the file on the computer stays', async () => {
    const file = await openFromComputer()
    const copyId = await syncedCopy(file.noteId)
    expect(removalPoints((await laptop.note(file.noteId))!)[1]).toBe(
      'A cópia sincronizada na pasta DrivePad do Google Drive também será removida (vai para a lixeira do Drive).',
    )

    await laptop.notes.remove(file.noteId)
    expect(await laptop.queue()).toMatchObject([{ noteId: file.noteId, operation: 'delete' }])
    expect(await laptop.sync()).toMatchObject({ status: 'ok', deleted: 1 })
    expect(drive.files.get(copyId)!.trashed).toBe(true)
    expect(drive.tree('alice')).toEqual([])
    expect(await laptop.queue()).toEqual([])
    file.expectUntouched()
  })

  it('3. removed offline: kept in the queue, and the copy in Drive is removed once back online', async () => {
    const file = await openFromComputer()
    const copyId = await syncedCopy(file.noteId)

    await laptop.notes.remove(file.noteId)
    drive.failNext('updateNoteFile', new DriveApiError('network', 0, 'offline'))
    expect(await laptop.sync()).toMatchObject({ status: 'offline', failed: 1 })
    expect(drive.files.get(copyId)!.trashed).toBe(false)
    expect(await laptop.queue()).toMatchObject([{ noteId: file.noteId, operation: 'delete', status: 'failed' }])
    expect(await activeIds(laptop)).not.toContain(file.noteId) // gone here at once, whatever the connection

    await laptop.expireBackoff()
    expect(await laptop.sync()).toMatchObject({ status: 'ok', deleted: 1 })
    expect(drive.files.get(copyId)!.trashed).toBe(true)
    expect(await laptop.queue()).toEqual([])
    file.expectUntouched()
  })

  it('4. does not come back: not with later syncs, on another device, after reloading, nor by opening the file again', async () => {
    const file = await openFromComputer()
    const copyId = await syncedCopy(file.noteId)
    await phone.sync()
    expect(await activeIds(phone)).toContain(file.noteId)

    await laptop.notes.remove(file.noteId)
    await laptop.sync()
    await phone.sync()
    await laptop.sync()
    await phone.sync()
    expect(await activeIds(laptop)).not.toContain(file.noteId)
    expect(await activeIds(phone)).not.toContain(file.noteId)
    // Reloading the app: what is stored, read again from scratch.
    expect((await createNotesRepository(laptop.db, laptop.now).listActive()).map((n) => n.id)).not.toContain(file.noteId)
    expect(drive.files.get(copyId)!.trashed).toBe(true)
    expect(drive.noteFile(file.noteId)).toBeUndefined() // no live file of it anywhere in Drive
    expect(drive.count('createNoteFile')).toBe(1) // only the first upload: nothing re-created it

    // Opening the same file later is a new note: the removed one stays removed.
    given.clear()
    const { opened } = await openTextFiles([{ name: 'notas.md', file: fileAt('C:/Users/ana/Documentos/notas.md') }], { notes: laptop.notes, access, handles })
    expect(opened).toMatchObject([{ how: 'created' }])
    expect(opened[0].noteId).not.toBe(file.noteId)
    expect(await activeIds(laptop)).toEqual([opened[0].noteId])
    file.expectUntouched()
  })

  it('7. with changes not yet sent: the deletion replaces them, and nothing sends them afterwards', async () => {
    const file = await openFromComputer()
    const copyId = await syncedCopy(file.noteId)
    const updates = drive.count('updateNoteFile')

    await laptop.notes.updateContent(file.noteId, `${ORIGINAL}\nEditado no DrivePad e ainda não enviado.\n`)
    expect(await laptop.queue()).toMatchObject([{ noteId: file.noteId, operation: 'upsert' }])
    await laptop.notes.remove(file.noteId)
    expect(await laptop.queue()).toMatchObject([{ noteId: file.noteId, operation: 'delete' }]) // one entry, now a deletion

    await laptop.sync()
    expect(drive.count('updateNoteFile')).toBe(updates + 1) // only moving it to the trash
    expect(drive.files.get(copyId)).toMatchObject({ trashed: true, content: ORIGINAL })
    await laptop.sync()
    await phone.sync()
    expect(drive.count('createNoteFile')).toBe(1)
    expect(await activeIds(phone)).not.toContain(file.noteId)
    // The unsaved edit was not written into the file either.
    file.expectUntouched()
  })

  it('7. tied to the account but removed before its first upload: nothing is ever created in Drive', async () => {
    const file = await openFromComputer()
    await laptop.notes.linkToAccount([file.noteId], 'alice')
    await laptop.notes.updateContent(file.noteId, 'mudou')
    await laptop.notes.remove(file.noteId)

    await laptop.sync()
    await laptop.sync()
    expect(drive.count('createNoteFile')).toBe(0)
    expect(drive.tree('alice')).toEqual([])
    expect(await laptop.queue()).toEqual([])
    file.expectUntouched()
  })

  it('8. the whole way (remove, sync, undo, remove again) asks nothing of the file and never writes or deletes it', async () => {
    const file = await openFromComputer()
    const copyId = await syncedCopy(file.noteId)

    await laptop.notes.remove(file.noteId)
    await laptop.sync()
    const back = (await laptop.notes.restore(file.noteId))!
    expect(isFromFile(back)).toBe(true) // undo brings it back still tied to its file
    expect(back.localFile).toEqual((await laptop.note(file.noteId))!.localFile)
    expect(given.get(file.noteId)).toBeDefined() // and Ctrl+S can still save into it in this window
    await laptop.sync()
    expect(drive.files.get(copyId)!.trashed).toBe(false)

    await laptop.notes.remove(file.noteId)
    await laptop.sync()
    await phone.sync()
    expect(drive.files.get(copyId)!.trashed).toBe(true)
    file.expectUntouched()
  })
})

describe('deleting any other note', () => {
  it('5. works as before: deleted at once, removed from Drive when synced, and can be undone', async () => {
    const note = await laptop.notes.create({ title: 'Lista', content: 'pão', accountId: 'alice' })
    expect(isFromFile(note)).toBe(false)
    await laptop.sync()
    const copyId = drive.noteFile(note.id)!.id

    await laptop.notes.remove(note.id)
    expect(await laptop.queue()).toMatchObject([{ noteId: note.id, operation: 'delete' }])
    await laptop.sync()
    expect(drive.files.get(copyId)!.trashed).toBe(true)
    await phone.sync()
    expect(await activeIds(phone)).not.toContain(note.id)

    await laptop.notes.restore(note.id)
    await laptop.sync()
    expect(drive.files.get(copyId)!.trashed).toBe(false)
    await phone.sync()
    expect(await activeIds(phone)).toContain(note.id)
    expect(access.write).not.toHaveBeenCalled()
  })
})
