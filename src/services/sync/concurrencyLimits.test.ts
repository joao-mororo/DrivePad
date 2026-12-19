import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DriveApiError } from '@/services/google/driveErrors'
import { FakeDrive } from '@/test/fakeDrive'
import { createDevice, type Device } from '@/test/syncHarness'
import type { DriveUser } from '@/types/google'
import { createConflictResolver } from './conflictResolution'

/**
 * What Drive gives no way to prevent (docs/ARCHITECTURE.md §8.8): it has no conditional write, so what it
 * holds may change between the last check and the write, and a request given up on may still be applied later.
 * The replacement itself still happens. What is guaranteed is that the replaced text is kept on the device that sent it.
 */

let drive: FakeDrive
let alice: DriveUser
let a: Device
let b: Device

const retry = async (d: Device) => {
  await d.expireBackoff()
  return d.sync()
}
/** Every place of a device where the user can find a text of the note. */
const textsOn = async (d: Device, id: string) => {
  const note = await d.note(id)
  return {
    note: note?.deletedAt === null ? note.content : null,
    conflict: note?.conflict?.remoteContent ?? null,
    kept: (await d.revisions(id)).map((r) => r.content),
  }
}
const only = (text: string) => ({ note: text, conflict: null, kept: [] })

/** Runs `change` after the device has checked the file and before its next write reaches Drive. */
function beforeNextWrite(change: () => Promise<unknown>) {
  let checked = false
  drive.onCall = async (method) => {
    if (method === 'getFile') checked = true
    if (method !== 'updateNoteFile') return
    drive.onCall = null
    expect(checked).toBe(true)
    await change()
  }
}
const edit = async (d: Device, id: string, text: string) => {
  await d.notes.updateContent(id, text)
  return d.sync()
}
/** The device stops waiting; the request goes on, and Drive applies it on `applyLate`. */
const giveUpOn = (method: 'createNoteFile' | 'updateNoteFile') =>
  drive.failNext(method, new DriveApiError('network', 0, 'timeout'), { afterApply: 'late' })

async function shared() {
  const { id } = await a.notes.create({ title: 'Nota', content: 'base', accountId: 'alice' })
  await a.sync()
  await b.sync()
  return id
}

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  drive = new FakeDrive()
  alice = drive.addUser('alice')
  a = await createDevice(drive, alice)
  b = await createDevice(drive, alice)
})
afterEach(async () => {
  await Promise.all([a, b].map((d) => d.close()))
  vi.restoreAllMocks()
})

describe('another device writes between the last check and the write', () => {
  it('its text is replaced in Drive, and kept as a copy on the device that wrote it', async () => {
    const id = await shared()
    beforeNextWrite(() => edit(b, id, 'do B'))
    expect(await edit(a, id, 'do A')).toMatchObject({ status: 'ok', uploaded: 1, conflicts: 0 })
    expect(drive.noteFile(id)?.content).toBe('do A')
    // B had been told that its text was in Drive. Until it syncs again, it still has it.
    expect(await textsOn(b, id)).toEqual(only('do B'))

    expect(await b.sync()).toMatchObject({ downloaded: 1, conflicts: 0 })
    await a.sync()
    expect(await textsOn(a, id)).toEqual(only('do A'))
    expect(await textsOn(b, id)).toEqual({ ...only('do A'), kept: ['do B'] })
    expect(await b.revisions(id)).toMatchObject([{ title: 'Nota', source: 'local', reason: 'overwritten', accountId: 'alice' }])
  })

  it('the same when what is being sent is the retry of a lost first upload', async () => {
    const { id } = await a.notes.create({ title: 'Nota', content: 'base', accountId: 'alice' })
    drive.failNext('createNoteFile', new DriveApiError('network', 0, 'timeout'), { afterApply: true })
    await a.sync()
    await b.sync()
    await a.notes.updateContent(id, 'do A')
    beforeNextWrite(() => edit(b, id, 'do B'))
    await retry(a)
    await b.sync()
    expect(await textsOn(b, id)).toEqual({ ...only('do A'), kept: ['do B'] })
  })

  it('if the other device went on writing before it synced again: a conflict there, and nothing more goes', async () => {
    const id = await shared()
    beforeNextWrite(() => edit(b, id, 'do B'))
    await edit(a, id, 'do A')
    expect(await edit(b, id, 'do B, e mais')).toMatchObject({ conflicts: 1 })
    expect(await textsOn(b, id)).toMatchObject({ note: 'do B, e mais', conflict: 'do A' })
  })

  it('if the write is a deletion: the note goes, and the other device keeps a copy of its text', async () => {
    const id = await shared()
    beforeNextWrite(() => edit(b, id, 'do B'))
    await a.notes.remove(id)
    await a.sync()
    await b.sync()
    expect(await textsOn(b, id)).toEqual({ note: null, conflict: null, kept: ['do B'] })
  })

  it('one request earlier, before the check, it is a conflict: the window is only that one request', async () => {
    const id = await shared()
    await a.notes.updateContent(id, 'do A')
    // The second read of the run is the check made right before sending (the first is of the DrivePad folder).
    let reads = 0
    drive.onCall = async (method) => {
      if (method !== 'getFile' || ++reads < 2) return
      drive.onCall = null
      await edit(b, id, 'do B')
    }
    expect(await a.sync()).toMatchObject({ conflicts: 1 })
    expect(await textsOn(a, id)).toMatchObject({ note: 'do A', conflict: 'do B' })
    expect(drive.noteFile(id)?.content).toBe('do B')
  })
})

describe('an update given up on is applied after a newer one', () => {
  /** `v1` timed out and is still on its way; `v2` was sent and confirmed. */
  async function newerConfirmed() {
    const id = await shared()
    giveUpOn('updateNoteFile')
    expect(await edit(a, id, 'v1')).toMatchObject({ status: 'offline' })
    await a.notes.updateContent(id, 'v2')
    expect(await retry(a)).toMatchObject({ status: 'ok', uploaded: 1 })
    expect(drive.noteFile(id)?.content).toBe('v2')
    return id
  }

  it('the older text comes back, and the newer one is kept as a copy on the device that wrote both', async () => {
    const id = await newerConfirmed()
    drive.applyLate()
    expect(drive.noteFile(id)?.content).toBe('v1')
    expect(await a.sync()).toMatchObject({ downloaded: 1, conflicts: 0 })
    await b.sync()
    expect(await textsOn(a, id)).toEqual({ ...only('v1'), kept: ['v2'] })
    expect(await textsOn(b, id)).toEqual(only('v1'))
  })

  it('a newer text of another device is kept in the same way', async () => {
    const id = await newerConfirmed()
    await b.sync()
    await edit(b, id, 'do B')
    drive.applyLate()
    await a.sync()
    await b.sync()
    expect(await textsOn(b, id)).toEqual({ ...only('v1'), kept: ['do B'] })
  })

  it('with something written and not sent yet: a conflict, and the newest text stays', async () => {
    const id = await newerConfirmed()
    await a.notes.updateContent(id, 'v3')
    drive.applyLate()
    expect(await a.sync()).toMatchObject({ conflicts: 1 })
    expect(await textsOn(a, id)).toMatchObject({ note: 'v3', conflict: 'v1' })
  })

  it('applied before the retry checks the file: recognized, and the newer text is sent over it', async () => {
    const id = await shared()
    giveUpOn('updateNoteFile')
    await edit(a, id, 'v1')
    await a.notes.updateContent(id, 'v2')
    drive.applyLate()
    expect(await retry(a)).toMatchObject({ status: 'ok', conflicts: 0 })
    await b.sync()
    for (const d of [a, b]) expect(await textsOn(d, id)).toEqual(only('v2'))
  })
})

it('a first upload given up on cannot do that: Drive refuses it, because the ID is taken', async () => {
  const { id } = await a.notes.create({ title: 'Nota', content: 'v1', accountId: 'alice' })
  giveUpOn('createNoteFile')
  await a.sync()
  await a.notes.updateContent(id, 'v2')
  expect(await retry(a)).toMatchObject({ status: 'ok', uploaded: 1 })
  expect(drive.applyLate()).toEqual([expect.objectContaining({ status: 409 })])
  expect(drive.noteFiles('alice', { includeTrashed: true }).map((f) => f.content)).toEqual(['v2'])
  await a.sync()
  expect(await textsOn(a, id)).toEqual(only('v2'))
})

/** A new file is waited for until Drive shows it once (unseenFiles.test.ts). After that, not finding it is how a file deleted forever looks like. */
describe('a file that was already shown stops being shown for a moment', () => {
  async function confirmedButUnseen() {
    const { id } = await a.notes.create({ title: 'Nota', content: 'texto', accountId: 'alice' })
    await a.sync()
    drive.unseen.add(drive.noteFile(id)!.id)
    return id
  }

  it('KNOWN LIMITATION: the note is taken as deleted in Drive; it comes back when the file shows', async () => {
    const id = await confirmedButUnseen()
    expect(await a.sync()).toMatchObject({ status: 'ok', deleted: 1 })
    expect(await textsOn(a, id)).toEqual({ note: null, conflict: null, kept: ['texto'] })
    drive.unseen.clear()
    await a.sync()
    expect(await textsOn(a, id)).toMatchObject({ note: 'texto', conflict: null })
    expect(drive.noteFiles('alice')).toHaveLength(1)
  })

  it('KNOWN LIMITATION: if it was edited meanwhile, there is a conflict that nobody caused', async () => {
    const id = await confirmedButUnseen()
    await a.notes.updateContent(id, 'texto, e mais')
    expect(await a.sync()).toMatchObject({ conflicts: 1 })
    expect(await a.note(id)).toMatchObject({ content: 'texto, e mais', conflict: { kind: 'deleted-remotely' } })
  })
})

describe('the copy of a replaced text', () => {
  it('has exactly what was written, and can be restored', async () => {
    const id = await shared()
    const exact = '\uFEFF# Título\r\n\r\n\t- [ ] pão ✓ \u00a0\r\n  fim  \n\n'
    beforeNextWrite(() => edit(b, id, exact))
    await edit(a, id, 'do A')
    await b.sync()
    const [copy] = await b.revisions(id)
    expect(copy.content).toBe(exact)
    expect((await createConflictResolver(b.db, b.now).restoreRevision(copy.id!)).content).toBe(exact)
  })

  it('is made however long the other device goes on writing before this one syncs again', async () => {
    const id = await shared()
    beforeNextWrite(() => edit(b, id, 'do B'))
    await edit(a, id, 'do A')
    for (let i = 0; i < 5; i++) {
      drive.userEdit(drive.noteFile(id)!.id, { name: `N${i}.txt` })
      await a.sync()
      await edit(a, id, `do A ${i}`)
    }
    await b.sync()
    expect(await textsOn(b, id)).toEqual({ ...only('do A 4'), kept: ['do B'] })
  })

  it('is made when only the title was changed here meanwhile', async () => {
    const id = await shared()
    beforeNextWrite(() => edit(b, id, 'do B'))
    await edit(a, id, 'do A')
    await b.notes.rename(id, 'Outro')
    await b.sync()
    expect(await textsOn(b, id)).toEqual({ ...only('do A'), kept: ['do B'] })
  })

  it('is not made again for the same text', async () => {
    const id = await shared()
    for (let i = 0; i < 3; i++) {
      await edit(b, id, 'do B')
      await a.sync()
      await edit(a, id, `do A ${i}`)
      await b.sync()
    }
    expect(await textsOn(b, id)).toEqual({ ...only('do A 2'), kept: ['do B'] })
  })

  it('is not made when the new text has everything the old one had', async () => {
    const id = await shared()
    await edit(b, id, 'pão\nleite')
    await a.sync()
    await edit(a, id, 'pão\novos\nleite e café')
    await edit(a, id, 'lista:\npão\nleite\ncafé')
    await b.sync()
    expect(await textsOn(b, id)).toEqual(only('lista:\npão\nleite\ncafé'))
  })

  it('is not made by a device that only received the text', async () => {
    const id = await shared()
    const c = await createDevice(drive, alice)
    await edit(a, id, 'do A')
    await c.sync()
    await edit(b, id, 'do B') // a conflict: b had not seen it
    await createConflictResolver(b.db, b.now).resolve(id, { type: 'keep-local' })
    await b.sync()
    await a.sync()
    await c.sync()
    expect(await textsOn(a, id)).toEqual({ ...only('do B'), kept: ['do A'] })
    expect(await textsOn(c, id)).toEqual(only('do B'))
    await c.close()
  })
})

describe('a deletion and a change cross each other', () => {
  it('deleted over a change: kept on both sides, the one that deleted included', async () => {
    const id = await shared()
    beforeNextWrite(() => edit(b, id, 'do B'))
    await a.notes.remove(id)
    await a.sync()
    expect((await a.revisions(id)).map((r) => [r.content, r.source, r.reason])).toEqual([['do B', 'remote', 'overwritten']])
    await b.sync()
    expect(await textsOn(b, id)).toEqual({ note: null, conflict: null, kept: ['do B'] })
  })

  it.each([
    ['keep-local', 'do A'],
    ['keep-remote', null],
  ] as const)('changed over a deletion: the user is asked, and %s is followed', async (type, live) => {
    const id = await shared()
    beforeNextWrite(async () => {
      await b.notes.remove(id)
      await b.sync()
    })
    expect(await edit(a, id, 'do A')).toMatchObject({ conflicts: 1 })
    expect((await a.note(id))?.conflict?.kind).toBe('deleted-remotely')
    await createConflictResolver(a.db, a.now).resolve(id, { type })
    for (const d of [a, b, a]) await retry(d)
    for (const d of [a, b]) expect((await textsOn(d, id)).note).toBe(live)
    expect((await textsOn(a, id)).kept).toContain('do A')
    expect(drive.noteFile(id)?.content).toBe(live ?? undefined)
  })
})

/**
 * Writes of other devices in the middle of a run, requests applied late, and new files that take a while to be
 * shown, all at once. Nobody deletes anything, so nothing may end up deleted, and no text may go without a copy.
 */
async function randomRaces(seed: number) {
  let state = seed
  const random = (n: number) => {
    state = (state + 0x6d2b79f5) | 0
    let x = Math.imul(state ^ (state >>> 15), 1 | state)
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
    return ((x ^ (x >>> 14)) >>> 0) % n
  }
  const all = [a, b, await createDevice(drive, alice)]
  const texts = new Map<string, Set<string>>()
  const log: string[] = []
  const change = async (d: Device, text: string) => {
    const notes = (await d.notes.listActive()).filter((n) => !n.conflict)
    if (notes.length === 0 || random(6) === 0) {
      const { id } = await d.notes.create({ title: `N${text}`, content: text, accountId: 'alice' })
      texts.set(id, new Set([text]))
      if (random(3) === 0) await d.notes.move(id, await d.folder(`F${text}`))
      return
    }
    const note = notes[random(notes.length)]
    await d.notes.updateContent(note.id, text)
    texts.get(note.id)!.delete(note.content)
    texts.get(note.id)!.add(text)
  }
  for (let n = 0; n < 30; n++) {
    const who = random(3)
    await change(all[who], `<${n}>`)
    if (random(3) === 0) continue
    drive.hideNew = random(2) === 0
    const fault = random(4)
    const method = random(3) === 0 ? 'createNoteFile' : 'updateNoteFile'
    if (fault === 0) drive.failNext(method, new DriveApiError('network', 0, 'timeout'), { afterApply: 'late' })
    if (fault === 1) drive.failNext(method, new DriveApiError('network', 0, 'timeout'), { afterApply: true })
    let calls = random(12)
    const other = all[(who + 1 + random(2)) % 3]
    if (random(2)) {
      drive.onCall = async () => {
        if (calls-- > 0) return
        drive.onCall = null
        await change(other, `[${n}]`)
        await retry(other)
      }
    }
    log.push(`${who}:${fault}:${calls}`)
    await retry(all[who])
    drive.onCall = null
    drive.clearFailures()
    if (random(3) === 0) drive.applyLate()
    if (random(3) === 0) drive.unseen.clear()
  }
  drive.applyLate()
  drive.hideNew = false
  for (let round = 0; round < 3; round++) for (const d of all) await retry(d)
  drive.unseen.clear()
  for (let round = 0; round < 6; round++) for (const d of all) await retry(d)

  const where = `seed ${seed}: ${log.join(' ')}`
  for (const [id, expected] of texts) {
    const found = new Set<string | null>()
    const states = []
    for (const d of all) {
      const { note, conflict, kept } = await textsOn(d, id)
      for (const text of [note, conflict, ...kept]) found.add(text)
      const row = await d.note(id)
      expect(row?.deletedAt, `${where} ${id} deleted or missing`).toBeNull()
      expect(row?.conflict?.kind ?? 'modified', `${where} ${id}`).toBe('modified')
      states.push(row)
    }
    for (const text of expected) expect(found.has(text), `${where} ${id} lost ${text}`).toBe(true)
    expect(drive.noteFiles('alice', { includeTrashed: true }).filter((f) => f.appProperties?.drivepadNoteId === id), `${where} ${id} duplicated`).toHaveLength(1)
    if (!states.some((s) => s?.conflict)) expect(new Set(states.map((s) => s?.content)).size, `${where} ${id} differs`).toBe(1)
  }
  await all[2].close()
}

it('random races on three devices: every text is kept somewhere, and nothing is taken as deleted', async () => {
  for (let seed = 1; seed <= 15; seed++) {
    await randomRaces(seed)
    await Promise.all([a, b].map((d) => d.close()))
    drive = new FakeDrive()
    alice = drive.addUser('alice')
    a = await createDevice(drive, alice)
    b = await createDevice(drive, alice)
  }
}, 30_000)
