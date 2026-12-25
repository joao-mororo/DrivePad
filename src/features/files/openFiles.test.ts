import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toFileName } from '@/features/notes/noteRules'
import type { FileAccess, FileSource } from '@/services/files/fileAccess'
import { FakeDrive } from '@/test/fakeDrive'
import { createDevice, type Device } from '@/test/syncHarness'
import type { DriveUser } from '@/types/google'
import { md5 } from '@/utils/md5'
import { openTextFiles, type GivenHandles } from './openFiles'
import { hasUnsavedFileChanges, saveToFile } from './saveFile'
import { MAX_TEXT_FILE_BYTES } from './textFiles'

/**
 * Files of this device opened as notes, and saved back into them. The files are a fake disk: handles are plain
 * data and the disk is a map, so what is read and written is exactly known. The handles given in a page are kept
 * in memory only (`given`): clearing it is the app opened again.
 */

interface DiskFile {
  bytes: Uint8Array
  lastModified: number
}
let disk: Map<string, DiskFile>
let clock: number
let drive: FakeDrive
let alice: DriveUser
const devices: Device[] = []

const handle = (path: string) => ({ kind: 'file', name: path.split('/').at(-1)!, path }) as unknown as FileSystemFileHandle
const pathOf = (h: FileSystemFileHandle) => (h as unknown as { path: string }).path
const encode = (text: string) => new TextEncoder().encode(text)
const put = (path: string, content: string | Uint8Array, lastModified = ++clock) => {
  disk.set(path, { bytes: typeof content === 'string' ? encode(content) : content, lastModified })
  return handle(path)
}
const fileAt = (path: string) => {
  const entry = disk.get(path)
  if (!entry) throw new DOMException('gone', 'NotFoundError')
  return new File([entry.bytes as BlobPart], path.split('/').at(-1)!, { lastModified: entry.lastModified })
}
const textAt = (path: string) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(disk.get(path)!.bytes)
let writable: boolean
const access: FileAccess = {
  sameEntry: async (a, b) => pathOf(a) === pathOf(b),
  read: async (h) => fileAt(pathOf(h)),
  write: vi.fn(async (h: FileSystemFileHandle, text: string) => void put(pathOf(h), text)),
  canWrite: async () => writable,
}
/** From the system or the file picker of Chromium: with handles. */
const launched = (...paths: string[]): FileSource[] => paths.map((path) => ({ name: path.split('/').at(-1)!, file: fileAt(path), handle: handle(path) }))
/** From a browser without handles (a plain file input): only the file's content. */
const picked = (...paths: string[]): FileSource[] => paths.map((path) => ({ name: path.split('/').at(-1)!, file: fileAt(path) }))

let given: Map<string, FileSystemFileHandle>
const handles: GivenHandles = {
  of: (noteId) => given.get(noteId),
  remember: (noteId, h) => void given.set(noteId, h),
  forget: (noteId) => void given.delete(noteId),
}
const appOpenedAgain = () => given.clear()

let device: Device
const open = (sources: FileSource[]) => openTextFiles(sources, { notes: device.notes, access, handles })
const save = async (noteId: string, force = false) =>
  saveToFile((await device.note(noteId))!, { notes: device.notes, access, handle: given.get(noteId), permission: Promise.resolve(writable), force })
const active = () => device.notes.listActive()

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  disk = new Map()
  clock = 1_000
  writable = true
  given = new Map()
  vi.mocked(access.write).mockClear()
  drive = new FakeDrive()
  alice = drive.addUser('alice')
  device = await createDevice(drive, alice)
  devices.push(device)
})
afterEach(async () => {
  await Promise.all(devices.splice(0).map((d) => d.close()))
  vi.restoreAllMocks()
})

describe('opening files', () => {
  it('.md, .txt, .json and .html: each its note, the text untouched, named as the file', async () => {
    const files = {
      'C:/docs/Relatório final.md': '# Título\r\n\r\n- item\r\n',
      'C:/docs/notas de reunião.txt': '\ufeffprimeira linha\nsegunda',
      'C:/docs/config.json': '{"a": [1, 2], "b": "<script>alert(1)</script>"}\n',
      'C:/docs/página.html': '<!doctype html><script>document.body.remove()</script><p>oi</p>',
    }
    for (const [path, text] of Object.entries(files)) put(path, text)
    const result = await open(launched(...Object.keys(files)))
    expect(result.refused).toEqual([])
    expect(result.opened.map((o) => o.how)).toEqual(['created', 'created', 'created', 'created'])
    const notes = await Promise.all(result.opened.map((o) => device.note(o.noteId)))
    expect(notes.map((n) => [toFileName(n!), n!.format, n!.content])).toEqual([
      ['Relatório final.md', 'markdown', files['C:/docs/Relatório final.md']],
      ['notas de reunião.txt', 'text', files['C:/docs/notas de reunião.txt']],
      ['config.json', 'text', files['C:/docs/config.json']],
      ['página.html', 'text', files['C:/docs/página.html']],
    ])
    for (const note of notes) {
      expect(note!.localFile).toMatchObject({ name: expect.any(String), hash: md5(note!.content) })
      // Never the handle: a note holding one can no longer be saved in Chromium.
      expect(Object.keys(note!.localFile!).sort()).toEqual(['hash', 'lastModified', 'name', 'size'])
      expect(note!.accountId).toBeNull() // of this device only, though an account is connected
    }
  })

  it('opening the same file again opens the same note, with handles or without', async () => {
    put('C:/a/dados.json', '{}')
    const first = await open(launched('C:/a/dados.json'))
    const again = await open(launched('C:/a/dados.json'))
    expect(again.opened).toEqual([{ name: 'dados.json', noteId: first.opened[0].noteId, how: 'reopened' }])
    // Twice in the same go: still one.
    const twice = await open(launched('C:/a/dados.json', 'C:/a/dados.json'))
    expect(new Set(twice.opened.map((o) => o.noteId))).toEqual(new Set([first.opened[0].noteId]))
    // Without handles, the same name, size and date.
    put('C:/b/log.txt', 'linha')
    const plain = await open(picked('C:/b/log.txt'))
    expect((await open(picked('C:/b/log.txt'))).opened[0]).toMatchObject({ noteId: plain.opened[0].noteId, how: 'reopened' })
    expect(await active()).toHaveLength(2)
  })

  it('where the browser cannot compare handles (it hangs or fails), the same name, size and date still tell the file', async () => {
    put('C:/h/plano.md', 'v1')
    const [{ noteId }] = (await open(launched('C:/h/plano.md'))).opened
    const compare = vi.spyOn(access, 'sameEntry').mockRejectedValue(new DOMException('late', 'TimeoutError'))
    expect((await open(launched('C:/h/plano.md'))).opened[0]).toMatchObject({ noteId, how: 'reopened' })
    // A file with another name is never asked about.
    put('C:/h/outro.md', 'x')
    compare.mockClear()
    await open(launched('C:/h/outro.md'))
    expect(compare).not.toHaveBeenCalled()
    compare.mockRestore()
  })

  it('keeps in memory the handle each file came with; read without one, its note has none to write with', async () => {
    put('C:/k/a.txt', 'a')
    put('C:/k/b.txt', 'b')
    const result = await open(launched('C:/k/a.txt', 'C:/k/b.txt'))
    expect(result.opened.map((o) => pathOf(given.get(o.noteId)!))).toEqual(['C:/k/a.txt', 'C:/k/b.txt'])
    await open(picked('C:/k/a.txt'))
    expect(given.has(result.opened[0].noteId)).toBe(false)
  })

  it('another file with the same name is another note, with a free name that keeps the extension', async () => {
    put('C:/um/dados.json', '1')
    put('C:/dois/dados.json', '2')
    const result = await open(launched('C:/um/dados.json', 'C:/dois/dados.json'))
    const names = await Promise.all(result.opened.map(async (o) => toFileName((await device.note(o.noteId))!)))
    expect(names).toEqual(['dados.json', 'dados 2.json'])
  })

  it('a file changed outside: its note takes the new text if it had nothing of its own, or both are kept', async () => {
    put('C:/x/lista.md', 'um')
    const [{ noteId }] = (await open(launched('C:/x/lista.md'))).opened
    put('C:/x/lista.md', 'um, dois')
    expect((await open(launched('C:/x/lista.md'))).opened[0]).toMatchObject({ noteId, how: 'updated' })
    expect((await device.note(noteId))!.content).toBe('um, dois')
    // Now both change.
    await device.notes.updateContent(noteId, 'um, dois (meu)')
    put('C:/x/lista.md', 'um, dois, três')
    const [diverged] = (await open(launched('C:/x/lista.md'))).opened
    expect(diverged).toMatchObject({ how: 'diverged', previousNoteId: noteId })
    expect((await device.note(noteId))!).toMatchObject({ content: 'um, dois (meu)' })
    expect((await device.note(noteId))!.localFile).toBeUndefined()
    expect((await device.note(diverged.noteId))!).toMatchObject({ content: 'um, dois, três', title: 'lista 2' })
    // And the file is now the new note's.
    expect((await open(launched('C:/x/lista.md'))).opened[0]).toMatchObject({ noteId: diverged.noteId, how: 'reopened' })
  })

  it('binary, other encodings, too large or gone: refused with the reason, and the others still open', async () => {
    put('C:/f/foto.png', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]))
    put('C:/f/fingindo.txt', new Uint8Array([0x25, 0x50, 0x44, 0x46, 0, 1, 2]))
    put('C:/f/antigo.txt', new Uint8Array([0x63, 0xe7, 0xe3, 0x6f]))
    put('C:/f/ok.csv', 'a;b\n1;2')
    const huge = { name: 'enorme.log', file: new File([], 'enorme.log') }
    Object.defineProperty(huge.file, 'size', { value: MAX_TEXT_FILE_BYTES + 1 })
    const read = vi.spyOn(huge.file, 'arrayBuffer')
    const result = await open([...launched('C:/f/foto.png', 'C:/f/fingindo.txt', 'C:/f/antigo.txt'), huge, { name: 'sumiu.md', file: null }, ...launched('C:/f/ok.csv')])
    expect(result.refused).toEqual([
      { name: 'foto.png', reason: 'binary' },
      { name: 'fingindo.txt', reason: 'binary' },
      { name: 'antigo.txt', reason: 'encoding' },
      { name: 'enorme.log', reason: 'too-large' },
      { name: 'sumiu.md', reason: 'unreadable' },
    ])
    expect(read).not.toHaveBeenCalled() // refused before reading
    expect(result.opened.map((o) => o.name)).toEqual(['ok.csv'])
    expect(await active()).toHaveLength(1)
  })
})

describe('knowing a file again: never by its name alone', () => {
  /** What a note is, to tell it was left exactly as it was. */
  const snapshot = async (noteId: string) => {
    const note = (await device.note(noteId))!
    return { title: note.title, content: note.content, localVersion: note.localVersion, localFile: note.localFile }
  }

  it('1. two files with the same name in different folders: two notes, in this page and after the app is opened again', async () => {
    put('C:/projeto-a/config.json', '{"a": 1}')
    put('C:/projeto-b/config.json', '{"b": 2}')
    const [a] = (await open(launched('C:/projeto-a/config.json'))).opened
    const [b] = (await open(launched('C:/projeto-b/config.json'))).opened
    // In this page the browser says it is another file: no warning about a doubt.
    expect(b).toEqual({ name: 'config.json', noteId: expect.any(String), how: 'created' })
    expect(b.noteId).not.toBe(a.noteId)
    const before = await snapshot(a.noteId)
    // The app opened again, the other project's file opened first: never into the first project's note.
    appOpenedAgain()
    put('C:/projeto-c/config.json', '{"c": 3}')
    const [c] = (await open(launched('C:/projeto-c/config.json'))).opened
    expect(c).toMatchObject({ how: 'created', apartFrom: expect.any(String) })
    expect([a.noteId, b.noteId]).not.toContain(c.noteId)
    expect(await snapshot(a.noteId)).toEqual(before)
    expect((await device.note(b.noteId))!.content).toBe('{"b": 2}')
    expect((await device.note(c.noteId))!.content).toBe('{"c": 3}')
  })

  it('2. the same name and size, even the same date, but another text: a new note, the other untouched', async () => {
    put('C:/um/notas.txt', 'abc', 5_000)
    const [first] = (await open(launched('C:/um/notas.txt'))).opened
    const before = await snapshot(first.noteId)
    appOpenedAgain()
    put('C:/dois/notas.txt', 'xyz', 5_000) // a copy that kept the date, then changed: only the text tells
    const [other] = (await open(launched('C:/dois/notas.txt'))).opened
    expect(other).toMatchObject({ how: 'created', apartFrom: first.noteId })
    expect(await snapshot(first.noteId)).toEqual(before)
    expect((await device.note(other.noteId))!.content).toBe('xyz')
    // Without handles at all (a browser without them), the same.
    put('C:/tres/notas.txt', 'qwe', 5_000)
    const [third] = (await open(picked('C:/tres/notas.txt'))).opened
    expect(third).toMatchObject({ how: 'created' })
    expect(await snapshot(first.noteId)).toEqual(before)
  })

  it('3. changed by another program while the app was closed: a new note; the previous one kept whole', async () => {
    put('C:/r/plano.md', 'v1')
    const [first] = (await open(launched('C:/r/plano.md'))).opened
    // With text of its own and without: neither is replaced.
    put('C:/r/rascunho.md', 'r1')
    const [draft] = (await open(launched('C:/r/rascunho.md'))).opened
    await device.notes.updateContent(draft.noteId, 'r1 editado')
    const before = { plano: await snapshot(first.noteId), rascunho: await snapshot(draft.noteId) }
    appOpenedAgain()
    put('C:/r/plano.md', 'v2 de fora')
    put('C:/r/rascunho.md', 'r2 de fora')
    const result = await open(launched('C:/r/plano.md', 'C:/r/rascunho.md'))
    expect(result.opened).toEqual([
      { name: 'plano.md', noteId: expect.any(String), how: 'created', apartFrom: first.noteId },
      { name: 'rascunho.md', noteId: expect.any(String), how: 'created', apartFrom: draft.noteId },
    ])
    expect(await snapshot(first.noteId)).toEqual(before.plano)
    expect(await snapshot(draft.noteId)).toEqual(before.rascunho)
    expect((await device.note(result.opened[0].noteId))!).toMatchObject({ content: 'v2 de fora', title: 'plano 2' })
    // From then on, in this page, the file is the new note's; nothing is ever written into the old one's.
    put('C:/r/plano.md', 'v3')
    expect((await open(launched('C:/r/plano.md'))).opened[0]).toMatchObject({ noteId: result.opened[0].noteId, how: 'updated' })
    expect(await snapshot(first.noteId)).toEqual(before.plano)
  })

  it('4. opened again in the same page: the same note, also once changed outside (the browser says it is the same file)', async () => {
    put('C:/p/lista.txt', 'um')
    const [first] = (await open(launched('C:/p/lista.txt'))).opened
    expect((await open(launched('C:/p/lista.txt'))).opened[0]).toEqual({ name: 'lista.txt', noteId: first.noteId, how: 'reopened' })
    put('C:/p/lista.txt', 'um, dois')
    expect((await open(launched('C:/p/lista.txt'))).opened[0]).toEqual({ name: 'lista.txt', noteId: first.noteId, how: 'updated' })
    expect((await device.note(first.noteId))!.content).toBe('um, dois')
    expect(await active()).toHaveLength(1)
  })

  it('5. no reliable way to tell: a new note, the previous kept; only the file exactly as DrivePad left it reopens', async () => {
    put('C:/q/dados.csv', 'a;b')
    const [first] = (await open(launched('C:/q/dados.csv'))).opened
    await device.notes.updateContent(first.noteId, 'a;b;meu')
    const before = await snapshot(first.noteId)
    // Exactly as DrivePad last read it (size, date and text), and only one note fits: reopened, and its own text kept.
    appOpenedAgain()
    expect((await open(launched('C:/q/dados.csv'))).opened[0]).toEqual({ name: 'dados.csv', noteId: first.noteId, how: 'reopened' })
    expect((await device.note(first.noteId))!.content).toBe('a;b;meu')
    // The browser cannot answer (it hangs) and the file changed: not known to be the same file.
    const compare = vi.spyOn(access, 'sameEntry').mockRejectedValue(new DOMException('late', 'TimeoutError'))
    put('C:/q/dados.csv', 'a;b;c')
    const [changed] = (await open(launched('C:/q/dados.csv'))).opened
    expect(changed).toMatchObject({ how: 'created', apartFrom: first.noteId })
    compare.mockRestore()
    expect(await snapshot(first.noteId)).toEqual(before)
    // Two notes fit exactly (two copies of one file, opened apart): nothing tells which, so a new one.
    appOpenedAgain()
    put('C:/w/igual.md', 'mesmo', 7_000)
    put('C:/z/igual.md', 'mesmo', 7_000)
    const [x] = (await open(picked('C:/w/igual.md'))).opened
    const [y] = (await open(picked('C:/z/igual.md'))).opened
    expect(y.noteId).toBe(x.noteId) // without handles, an exact copy is taken for the file: its text is the same
    await device.notes.create({ title: 'igual 2', format: 'markdown', content: 'mesmo', accountId: null, localFile: (await device.note(x.noteId))!.localFile })
    expect((await open(picked('C:/w/igual.md'))).opened[0]).toMatchObject({ how: 'created' })
    expect((await device.note(x.noteId))!.content).toBe('mesmo')
  })
})

describe('saving into the file', () => {
  it('writes the note into its file, byte for byte, and then has nothing left to save', async () => {
    put('C:/s/app.ts', '\ufeffconst a = 1\r\n')
    const [{ noteId }] = (await open(launched('C:/s/app.ts'))).opened
    await device.notes.updateContent(noteId, '\ufeffconst a = 2\r\n')
    expect(hasUnsavedFileChanges((await device.note(noteId))!)).toBe(true)
    expect(await save(noteId)).toBe('saved')
    expect(textAt('C:/s/app.ts')).toBe('\ufeffconst a = 2\r\n')
    expect(hasUnsavedFileChanges((await device.note(noteId))!)).toBe(false)
    expect(await save(noteId)).toBe('unchanged')
    expect(access.write).toHaveBeenCalledTimes(1)
    // Opened again: the same note, nothing to take.
    expect((await open(launched('C:/s/app.ts'))).opened[0]).toMatchObject({ noteId, how: 'reopened' })
  })

  it('never over a change made by another program, unless the user says so', async () => {
    put('C:/s/notas.txt', 'v1')
    const [{ noteId }] = (await open(launched('C:/s/notas.txt'))).opened
    await device.notes.updateContent(noteId, 'v1 + DrivePad')
    put('C:/s/notas.txt', 'v1 + outro programa')
    expect(await save(noteId)).toBe('changed')
    expect(textAt('C:/s/notas.txt')).toBe('v1 + outro programa')
    expect(await save(noteId, true)).toBe('saved')
    expect(textAt('C:/s/notas.txt')).toBe('v1 + DrivePad')
  })

  it('without permission, without the file or without a handle: nothing written, the note kept', async () => {
    put('C:/s/a.md', 'a')
    const [{ noteId }] = (await open(launched('C:/s/a.md'))).opened
    await device.notes.updateContent(noteId, 'b')
    writable = false
    expect(await save(noteId)).toBe('denied')
    writable = true
    disk.delete('C:/s/a.md')
    expect(await save(noteId)).toBe('missing')
    put('C:/s/b.md', 'b')
    const [plain] = (await open(picked('C:/s/b.md'))).opened
    expect(await save(plain.noteId)).toBe('no-file')
    vi.mocked(access.write).mockRejectedValueOnce(new DOMException('locked', 'NoModificationAllowedError'))
    put('C:/s/a.md', 'a')
    expect(await save(noteId)).toBe('failed')
    expect(access.write).toHaveBeenCalledTimes(1)
    expect((await device.note(noteId))!.content).toBe('b')
  })
})

describe('Google Drive', () => {
  it('an opened file is not sent; linked to the account by the user, it goes with its very name and text', async () => {
    put('C:/d/dados.json', '{"x": 1}\r\n')
    put('C:/d/Leia-me.md', '# Oi')
    const result = await open(launched('C:/d/dados.json', 'C:/d/Leia-me.md'))
    await device.sync()
    expect(drive.noteFiles('alice')).toEqual([])
    await device.notes.linkToAccount(result.opened.map((o) => o.noteId), alice.permissionId)
    await device.sync()
    expect(drive.noteFiles('alice').map((f) => [f.name, f.content]).sort()).toEqual([
      ['Leia-me.md', '# Oi'],
      ['dados.json', '{"x": 1}\r\n'],
    ])
    // Saving into the file and syncing are separate: the link stays, and another device gets no link.
    const other = await createDevice(drive, alice)
    devices.push(other)
    await other.sync()
    const there = (await other.notes.listActive()).find((n) => n.title === 'dados.json')!
    expect(there.content).toBe('{"x": 1}\r\n')
    expect(there.localFile).toBeUndefined()
    expect((await device.note(result.opened[0].noteId))!.localFile).toBeDefined()
  })
})
