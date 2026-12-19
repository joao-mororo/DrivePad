import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DriveApiError } from '@/services/google/driveErrors'
import { FakeDrive } from '@/test/fakeDrive'
import { createDevice, type Device } from '@/test/syncHarness'
import type { DriveUser } from '@/types/google'
import { createConflictResolver } from './conflictResolution'

/**
 * The answer to an upload is lost: the file may be in Drive or not, and other
 * devices may have changed it by the time this one tries again. Trying again
 * never replaces what it has not seen, and never makes a second file.
 */

let drive: FakeDrive
let alice: DriveUser
const devices: Device[] = []
const device = async () => {
  const d = await createDevice(drive, alice)
  devices.push(d)
  return d
}
const lost = () => new DriveApiError('network', 0, 'timeout')
const loseAnswer = (method: 'createNoteFile' | 'updateNoteFile') => drive.failNext(method, lost(), { afterApply: true })
const retry = async (d: Device) => {
  await d.expireBackoff()
  return d.sync()
}
const create = (d: Device, content: string) => d.notes.create({ title: 'Nota', content, accountId: 'alice' })
const files = () => drive.noteFiles('alice', { includeTrashed: true })
const texts = async (d: Device, id: string) => {
  const note = await d.note(id)
  return { content: note?.content, status: note?.syncStatus, other: note?.conflict?.remoteContent }
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  drive = new FakeDrive()
  alice = drive.addUser('alice')
})
afterEach(async () => {
  await Promise.all(devices.splice(0).map((d) => d.close()))
  vi.restoreAllMocks()
})

describe('the first upload of a note', () => {
  /** `a` created the note and never knew it arrived; `b` got it and changed it. */
  async function changedElsewhere() {
    const [a, b] = [await device(), await device()]
    const note = await create(a, 'primeiro')
    loseAnswer('createNoteFile')
    expect(await a.sync()).toMatchObject({ status: 'offline' })
    await b.sync()
    await b.notes.updateContent(note.id, 'do B')
    await b.sync()
    expect(drive.noteFile(note.id)?.content).toBe('do B')
    return { a, b, id: note.id }
  }

  it('changed by another device before the retry: the newer text stays, and comes here', async () => {
    const { a, b, id } = await changedElsewhere()
    await retry(a)
    expect(drive.noteFile(id)?.content).toBe('do B')
    // Nothing was changed here since it was sent, so there is nothing to decide.
    expect(await texts(a, id)).toEqual({ content: 'do B', status: 'synced', other: undefined })
    await b.sync()
    expect(await texts(b, id)).toMatchObject({ content: 'do B', status: 'synced' })
    expect(files()).toHaveLength(1)
  })

  it.each([
    ['keep-local', 'do A'],
    ['keep-remote', 'do B'],
  ] as const)('changed on both: a conflict with the two texts, and %s is what is sent', async (type, chosen) => {
    const { a, b, id } = await changedElsewhere()
    await a.notes.updateContent(id, 'do A')
    expect(await retry(a)).toMatchObject({ conflicts: 1 })
    expect(drive.noteFile(id)?.content).toBe('do B')
    expect(await texts(a, id)).toEqual({ content: 'do A', status: 'conflict', other: 'do B' })
    expect((await a.revisions(id)).map((r) => r.content).sort()).toEqual(['do A', 'do B'])

    await createConflictResolver(a.db, a.now).resolve(id, { type })
    await a.sync()
    await b.sync()
    for (const d of [a, b]) expect(await texts(d, id)).toMatchObject({ content: chosen, status: 'synced' })
    expect(files()).toHaveLength(1)
  })

  it('changed here only, several times: the last text is sent over the first, with no conflict', async () => {
    const a = await device()
    const note = await create(a, 'v1')
    loseAnswer('createNoteFile')
    await a.sync()
    for (const text of ['v2', 'v3', 'v4']) await a.notes.updateContent(note.id, text)
    expect(await retry(a)).toMatchObject({ status: 'ok', conflicts: 0 })
    expect(drive.noteFile(note.id)?.content).toBe('v4')
    expect(files()).toHaveLength(1)
  })

  it.each([0, 1, 2, 3])('answers lost %i more times, with an edit in between: one file, no conflict', async (more) => {
    const a = await device()
    const note = await create(a, 'v0')
    loseAnswer('createNoteFile')
    await a.sync()
    for (let i = 1; i <= more; i++) {
      await a.notes.updateContent(note.id, `v${i}`)
      loseAnswer('updateNoteFile')
      expect(await retry(a)).toMatchObject({ status: 'offline', conflicts: 0 })
      expect(drive.noteFile(note.id)?.content).toBe(`v${i}`)
    }
    await a.notes.updateContent(note.id, 'final')
    expect(await retry(a)).toMatchObject({ status: 'ok', conflicts: 0 })
    expect(drive.noteFile(note.id)?.content).toBe('final')
    expect(await texts(a, note.id)).toMatchObject({ content: 'final', status: 'synced' })
    expect(files()).toHaveLength(1)
  })

  it('not found by searches yet: recognized by its ID, not created again', async () => {
    const a = await device()
    const note = await create(a, 'v1')
    loseAnswer('createNoteFile')
    await a.sync()
    drive.lagging.add(files()[0].id)
    await a.notes.updateContent(note.id, 'v2')
    expect(await retry(a)).toMatchObject({ status: 'ok', conflicts: 0 })
    expect(files()).toHaveLength(1)
    expect(drive.noteFile(note.id)?.content).toBe('v2')
    expect(await texts(a, note.id)).toMatchObject({ status: 'synced' })
  })

  it('not found even by its ID (a 404 right after the failure): still one file, and nothing replaced', async () => {
    const { a, b, id } = await changedElsewhere()
    const [file] = files()
    drive.unseen.add(file.id)
    await a.notes.updateContent(id, 'do A')
    await retry(a)
    await retry(a)
    expect(files()).toHaveLength(1)
    expect(file.content).toBe('do B')
    drive.unseen.clear()
    await retry(a)
    expect(file.content).toBe('do B')
    expect(await texts(a, id)).toEqual({ content: 'do A', status: 'conflict', other: 'do B' })
    await b.sync()
    expect((await b.note(id))?.content).toBe('do B')
  })

  it('it never arrived: sent again, once', async () => {
    const a = await device()
    const note = await create(a, 'v1')
    for (let i = 0; i < 3; i++) {
      drive.failNext('createNoteFile', lost())
      await retry(a)
    }
    expect(files()).toHaveLength(0)
    await a.notes.updateContent(note.id, 'v2')
    expect(await retry(a)).toMatchObject({ status: 'ok', uploaded: 1 })
    expect(files().map((f) => f.content)).toEqual(['v2'])
  })

  it('the file was deleted forever meanwhile: its ID cannot be used again, so the note gets another', async () => {
    const a = await device()
    const note = await create(a, 'v1')
    loseAnswer('createNoteFile')
    await a.sync()
    drive.userDeleteForever(files()[0].id)
    await retry(a)
    await retry(a)
    expect(files().map((f) => f.content)).toEqual(['v1'])
    expect(await texts(a, note.id)).toMatchObject({ content: 'v1', status: 'synced' })
  })

  it('renamed and moved elsewhere before the retry: both are kept', async () => {
    const [a, b] = [await device(), await device()]
    const folderId = await b.folder('Estudos')
    const note = await create(a, 'v1')
    loseAnswer('createNoteFile')
    await a.sync()
    await b.sync()
    await b.notes.rename(note.id, 'Outro nome')
    await b.notes.move(note.id, folderId)
    await b.sync()
    await a.notes.updateContent(note.id, 'v2')
    for (const d of [a, a, b]) await retry(d)
    expect(drive.tree('alice')).toEqual(['Estudos/Outro nome.md'])
    for (const d of [a, b]) expect(await d.note(note.id)).toMatchObject({ title: 'Outro nome', folderId, content: 'v2', syncStatus: 'synced' })
  })

  describe('and the note is deleted here before the retry', () => {
    it('unchanged elsewhere: its file goes to the trash', async () => {
      const a = await device()
      const note = await create(a, 'v1')
      loseAnswer('createNoteFile')
      await a.sync()
      await a.notes.remove(note.id)
      await retry(a)
      expect(drive.noteFile(note.id)).toBeUndefined()
      expect(files()).toHaveLength(1)
    })

    it('changed elsewhere: the user decides, and the other text is not thrown away', async () => {
      const { a, id } = await changedElsewhere()
      await a.notes.remove(id)
      await retry(a)
      expect(drive.noteFile(id)?.content).toBe('do B')
      expect((await a.note(id))?.conflict).toMatchObject({ kind: 'modified-after-delete', remoteContent: 'do B' })
    })

    it('not found yet: the deletion waits instead of taking the upload for failed', async () => {
      const a = await device()
      const note = await create(a, 'v1')
      loseAnswer('createNoteFile')
      await a.sync()
      drive.unseen.add(files()[0].id)
      await a.notes.remove(note.id)
      await retry(a)
      expect(await a.queue()).toHaveLength(1)
      drive.unseen.clear()
      await retry(a)
      expect(drive.noteFile(note.id)).toBeUndefined()
      expect(await a.queue()).toEqual([])
    })
  })

  it('deleted by another device before the retry: deleted here too, with a copy', async () => {
    const [a, b] = [await device(), await device()]
    const note = await create(a, 'v1')
    loseAnswer('createNoteFile')
    await a.sync()
    await b.sync()
    await b.notes.remove(note.id)
    await b.sync()
    await retry(a)
    expect((await a.note(note.id))?.deletedAt).not.toBeNull()
    expect((await a.revisions(note.id)).map((r) => r.content)).toEqual(['v1'])
    expect(drive.noteFile(note.id)).toBeUndefined()
  })
})

describe('an upload of changes', () => {
  async function synced(...others: Device[]) {
    const a = await device()
    const note = await create(a, 'base')
    await a.sync()
    for (const d of others) await d.sync()
    return { a, id: note.id }
  }

  it('lost more than once, with edits in between: its own earlier text is not taken for a conflict', async () => {
    const { a, id } = await synced()
    for (const text of ['v1', 'v2', 'v3']) {
      await a.notes.updateContent(id, text)
      loseAnswer('updateNoteFile')
      expect(await retry(a)).toMatchObject({ status: 'offline', conflicts: 0 })
    }
    await a.notes.updateContent(id, 'final')
    expect(await retry(a)).toMatchObject({ status: 'ok', conflicts: 0 })
    expect(drive.noteFile(id)?.content).toBe('final')
  })

  it('changed by another device over the lost one: a conflict, and neither text goes', async () => {
    const b = await device()
    const { a, id } = await synced(b)
    await a.notes.updateContent(id, 'do A')
    loseAnswer('updateNoteFile')
    await a.sync()
    await b.sync()
    await b.notes.updateContent(id, 'do B')
    await b.sync()
    await a.notes.updateContent(id, 'do A, depois')
    await retry(a)
    expect(drive.noteFile(id)?.content).toBe('do B')
    expect(await texts(a, id)).toEqual({ content: 'do A, depois', status: 'conflict', other: 'do B' })
  })
})

describe('three devices', () => {
  it('two of them change the note whose first answer was lost: every text is kept somewhere', async () => {
    const [a, b, c] = [await device(), await device(), await device()]
    const note = await create(a, 'primeiro')
    loseAnswer('createNoteFile')
    await a.sync()
    for (const d of [b, c]) await d.sync()
    await a.notes.updateContent(note.id, 'do A')
    await b.notes.updateContent(note.id, 'do B')
    await c.notes.updateContent(note.id, 'do C')
    await b.sync()
    expect(await c.sync()).toMatchObject({ conflicts: 1 })
    await retry(a)
    expect(drive.noteFile(note.id)?.content).toBe('do B')
    expect(await texts(a, note.id)).toEqual({ content: 'do A', status: 'conflict', other: 'do B' })
    expect(await texts(c, note.id)).toEqual({ content: 'do C', status: 'conflict', other: 'do B' })
    expect(files()).toHaveLength(1)
  })

  it('another device changes it at any moment of the retry up to the last check: never replaced', async () => {
    // Where each request of the retry is an opportunity for the other device.
    for (let moment = 0; ; moment++) {
      const [a, b, c] = [await device(), await device(), await device()]
      const note = await create(a, 'primeiro')
      loseAnswer('createNoteFile')
      await a.sync()
      await b.sync()
      await c.sync()
      await a.notes.updateContent(note.id, 'do A')
      let calls = 0
      let reached = false
      let afterLastCheck = false
      drive.onCall = async (method) => {
        if (calls++ !== moment) return
        drive.onCall = null
        reached = true
        // Drive has no conditional write: between the last check and the write there is nothing to be done (§8.8).
        afterLastCheck = method === 'updateNoteFile'
        if (afterLastCheck) return
        await b.notes.updateContent(note.id, 'do B')
        await b.sync()
      }
      await retry(a)
      drive.onCall = null
      for (const d of [a, b, c, a, b, c]) await retry(d)
      if (reached && !afterLastCheck) {
        const everywhere = new Set<string | null | undefined>()
        for (const d of [a, b, c]) for (const text of Object.values(await texts(d, note.id))) everywhere.add(text)
        expect([...everywhere], `moment ${moment}`).toEqual(expect.arrayContaining(['do A', 'do B']))
      }
      expect(files().filter((f) => f.appProperties?.drivepadNoteId === note.id), `moment ${moment}`).toHaveLength(1)
      if (!reached) {
        expect(moment).toBeGreaterThan(4)
        break
      }
    }
    // 7 moments of about 12 complete syncs each: about 6 s alone, more with the whole suite running.
  }, 20_000)

  it('three devices lose the answers to their first uploads and sync at the same time: no duplicates', async () => {
    const all = [await device(), await device(), await device()]
    const ids: string[] = []
    for (const [i, d] of all.entries()) {
      ids.push((await d.notes.create({ title: `N${i}`, content: `${i}`, accountId: 'alice' })).id)
      loseAnswer('createNoteFile')
      await d.sync()
    }
    for (let round = 0; round < 4; round++) await Promise.all(all.map(retry))
    expect(drive.tree('alice')).toEqual(['N0.md', 'N1.md', 'N2.md'])
    expect(files()).toHaveLength(3)
    for (const d of all) for (const [i, id] of ids.entries()) expect(await texts(d, id)).toEqual({ content: `${i}`, status: 'synced', other: undefined })
  })
})

/**
 * Three devices that create, edit, rename, move and delete the same notes while answers are lost, new
 * files take a while to show up and some requests never arrive. A text may only go when the
 * device that replaced or deleted it had it in front of it.
 */
async function randomAnswers(seed: number) {
  let state = seed
  // mulberry32: the remainders of a simpler generator repeat after a few draws, and hardly anything gets mixed.
  const random = (n: number) => {
    state = (state + 0x6d2b79f5) | 0
    let x = Math.imul(state ^ (state >>> 15), 1 | state)
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
    return ((x ^ (x >>> 14)) >>> 0) % n
  }
  const all = [await device(), await device(), await device()]
  const seen = new Map<string, Set<string>>()
  const log: string[] = []
  const step = async (n: number) => {
    const who = random(3)
    const d = all[who]
    const notes = (await d.notes.listActive()).filter((note) => !note.conflict)
    const note = notes[random(Math.max(1, notes.length))]
    const kind = random(16)
    log.push(`${who}:${kind}`)
    if (kind < 2) {
      const created = await d.notes.create({ title: `N${n}`, content: `t${n}`, accountId: 'alice' })
      seen.set(created.id, new Set([`t${n}`]))
    } else if (kind < 6 && note) {
      await d.notes.updateContent(note.id, `t${n}`)
      seen.get(note.id)!.delete(note.content)
      seen.get(note.id)!.add(`t${n}`)
    } else if (kind === 6 && note) await d.notes.rename(note.id, `R${n}`)
    else if (kind === 7 && note) {
      const [folder] = await d.folders.listActive()
      await d.notes.move(note.id, folder?.id ?? (await d.folder(`F${n}`)))
    } else if (kind === 8 && note && random(3) === 0) {
      await d.notes.remove(note.id)
      seen.get(note.id)!.delete(note.content)
    } else {
      if (random(2)) drive.unseen.clear()
      if (random(2)) drive.lagging.clear()
      const before = new Set(drive.files.keys())
      const method = (['createNoteFile', 'createNoteFile', 'updateNoteFile', 'updateNoteFile', 'getFile', 'generateIds', null, null] as const)[random(8)]
      if (method) drive.failNext(method, lost(), { afterApply: random(4) > 0 })
      await retry(d)
      drive.clearFailures()
      const recorded = new Set((await d.db.notes.toArray()).map((x) => x.driveFileId))
      // Only files that no device knows about can take a while to show up even by ID.
      for (const file of files()) {
        if (before.has(file.id)) continue
        if (random(2)) drive.lagging.add(file.id)
        if (!recorded.has(file.id) && random(2)) drive.unseen.add(file.id)
      }
    }
  }
  for (let n = 0; n < 40; n++) await step(n)
  drive.unseen.clear()
  drive.lagging.clear()
  for (let round = 0; round < 6; round++) for (const d of all) await retry(d)

  const where = `seed ${seed}: ${log.join(' ')}`
  for (const [id, expected] of seen) {
    const kept = new Set<string | null>()
    const states = []
    for (const d of all) {
      const here = await d.note(id)
      states.push(here)
      for (const text of [here?.content, here?.conflict?.remoteContent, ...(await d.revisions(id)).map((r) => r.content)]) kept.add(text ?? null)
    }
    for (const text of expected) expect(kept.has(text), `${where}\n${id} lost ${text}`).toBe(true)
    expect(files().filter((f) => f.appProperties?.drivepadNoteId === id).length, `${where}\n${id} duplicated`).toBeLessThanOrEqual(1)
    if (states.some((s) => s?.conflict)) continue
    const live = states.map((s) => (s && s.deletedAt === null ? `${s.title}|${s.folderId ?? null}|${s.content}` : null))
    expect(new Set(live).size, `${where}\n${id} differs: ${live.join(' / ')}`).toBe(1)
  }
}

it('random lost answers on three devices: no text replaced unseen, no duplicates, and all end up the same', async () => {
  for (let seed = 1; seed <= 25; seed++) {
    await randomAnswers(seed)
    await Promise.all(devices.splice(0).map((d) => d.close()))
    drive = new FakeDrive()
    alice = drive.addUser('alice')
  }
}, 30_000)
