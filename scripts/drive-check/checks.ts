import { DRIVE_API } from '@/services/google/driveClient'
import { DriveApiError } from '@/services/google/driveErrors'
import { md5 } from '@/utils/md5'
import { pause, UPLOAD, type Lab } from './lab'

/** `ok: null`: a measurement, with no right answer. */
export interface Result {
  name: string
  ok: boolean | null
  data: unknown
}

const CUTS = [20, 60, 120, 200, 300, 450, 700, 1000]
const statusOf = (error: unknown) => (error instanceof DriveApiError ? error.status : String(error))
const attempt = async (request: Promise<unknown>) => request.then(() => 200 as const, statusOf)

/** How long until `seen` holds, how many times it did not, and the answer to the first look. */
async function until(seen: () => Promise<boolean>, limit = 15_000) {
  const start = performance.now()
  for (let misses = 0; ; misses++) {
    if (await seen()) return { ms: Math.round(performance.now() - start), misses }
    if (performance.now() - start > limit) return { ms: null, misses }
    await pause(150)
  }
}

export async function runChecks(lab: Lab, report: (result: Result) => void, only = /./) {
  const check = async (name: string, run: () => Promise<[boolean | null, unknown]>) => {
    if (!only.test(name)) return
    try {
      const [ok, data] = await run()
      report({ name, ok, data })
    } catch (error) {
      report({ name, ok: false, data: { threw: String(error).slice(0, 300) } })
    }
  }
  await lab.folder('DrivePad: teste de sincronização (pode apagar)')
  const folder = await lab.folder('1 cliente')
  const { api, fail } = lab.client()
  const note = (content: string) => ({ noteId: crypto.randomUUID(), name: 'Nota.txt', content })
  const reserve = async () => (await api.generateIds(1))[0]
  /** A file already visible by ID, for checks about something else. */
  const existing = async (content: string) => {
    const id = await reserve()
    await api.createNoteFile(folder, { ...note(content), id })
    await until(async () => (await api.getFile(id)) !== null)
    return id
  }
  const copies = async (noteId: string) => (await api.listFolderFiles([folder])).filter((f) => f.appProperties?.drivepadNoteId === noteId).length

  // ---------------- Reserved IDs with the multipart upload of notes ----------------

  await check('1.1 generateIds + criação multipart usam o ID reservado', async () => {
    const ids = await api.generateIds(3)
    const sent = { ...note('pão ✓\n'), id: ids[0] }
    const file = await api.createNoteFile(folder, sent)
    const visible = await until(async () => (await api.getFile(ids[0]))?.md5Checksum === md5(sent.content))
    return [new Set(ids).size === 3 && file.id === ids[0] && visible.ms !== null, { ids: ids.length, sameId: file.id === ids[0], visible }]
  })

  await check('1.2 resposta perdida: repetir com outro texto dá 409, e o primeiro fica', async () => {
    const rounds = []
    for (let i = 0; i < 6; i++) {
      const sent = { ...note('primeiro'), id: await reserve() }
      fail({ kind: 'drop' })
      const first = await attempt(api.createNoteFile(folder, sent))
      const repeated = await attempt(api.createNoteFile(folder, { ...sent, content: 'segundo' }))
      await until(async () => (await api.getFile(sent.id)) !== null)
      rounds.push({ first, repeated, content: await api.downloadContent(sent.id) })
    }
    return [rounds.every((r) => r.first === 0 && r.repeated === 409 && r.content === 'primeiro'), rounds]
  })

  await check('1.3 envio interrompido em momentos diferentes: repetir nunca cria dois', async () => {
    const rounds = []
    for (const ms of CUTS) {
      const sent = { ...note('primeiro'), id: await reserve() }
      fail({ kind: 'cut', ms })
      const first = await attempt(api.createNoteFile(folder, sent))
      const visible = (await api.getFile(sent.id)) !== null
      const repeated = first === 200 ? null : await attempt(api.createNoteFile(folder, { ...sent, content: 'segundo' }))
      rounds.push({ ms, first, visible, repeated, sent })
    }
    await pause(5000)
    const data: (Omit<(typeof rounds)[number], 'sent'> & { copies: number; content: string })[] = []
    for (const { sent, ...round } of rounds) data.push({ ...round, copies: await copies(sent.noteId), content: await api.downloadContent(sent.id) })
    const right = (r: (typeof data)[number]) => r.copies === 1 && r.content === (r.repeated === 200 ? 'segundo' : 'primeiro') && (r.repeated === null || r.repeated === 200 || r.repeated === 409)
    return [data.every(right), data]
  })

  await check('1.4 dois envios ao mesmo tempo com o mesmo ID', async () => {
    const sent = { ...note('x'), id: await reserve() }
    const answers = await Promise.all(['um', 'dois'].map((content) => attempt(api.createNoteFile(folder, { ...sent, content }))))
    await pause(5000)
    return [answers.filter((s) => s === 200).length === 1 && (await copies(sent.noteId)) === 1, { answers }]
  })

  await check('1.5 ID de arquivo na lixeira dá 409; ID inventado dá 400', async () => {
    const sent = { ...note('x'), id: await reserve() }
    await api.createNoteFile(folder, sent)
    await until(async () => (await api.getFile(sent.id)) !== null)
    await api.updateNoteFile(sent.id, { trashed: true })
    const trashed = await attempt(api.createNoteFile(folder, sent))
    const invented = await attempt(api.createNoteFile(folder, { ...sent, id: `1${'Ab3'.repeat(10)}xy` }))
    return [trashed === 409 && invented === 400, { trashed, invented }]
  })

  await check('1.6 pasta com ID reservado: repetir a criação dá 409, sem segunda pasta', async () => {
    // Not used by the app yet. If it works, the creation of a folder can be repeated without any doubt.
    const id = await reserve()
    const body = JSON.stringify({ id, name: 'Pasta 1.6', mimeType: 'application/vnd.google-apps.folder', parents: [folder] })
    const create = () => lab.raw(`${DRIVE_API}/files?fields=id`, { method: 'POST', body, headers: { 'Content-Type': 'application/json' } })
    const [first, repeated] = [await create(), await create()]
    await pause(5000)
    const found = (await api.listChildren(folder)).filter((f) => f.name === 'Pasta 1.6').length
    return [first.status === 200 && repeated.status === 409 && found === 1, { first: first.status, sameId: first.text.includes(id), repeated: repeated.status, found }]
  })

  // ---------------- Eventual consistency ----------------

  await check('2.1 quanto demora para um arquivo criado aparecer por ID e na busca', async () => {
    const rounds = []
    for (let i = 0; i < 8; i++) {
      const sent = { ...note(`c${i}`), id: await reserve() }
      fail({ kind: 'drop' })
      await attempt(api.createNoteFile(folder, sent))
      const [byId, byNote, inFolder] = await Promise.all([
        until(async () => (await api.getFile(sent.id)) !== null),
        until(async () => (await api.findNoteFile(folder, sent.noteId)) !== null),
        until(async () => (await copies(sent.noteId)) > 0),
      ])
      // Once shown, does it ever stop being shown?
      let gone = 0
      for (let look = 0; look < 8; look++) if ((await api.getFile(sent.id)) === null) gone++
      rounds.push({ byId, byNote, inFolder, gone })
    }
    return [rounds.every((r) => r.byId.ms !== null && r.gone === 0), rounds]
  })

  await check('2.2 depois de atualizar, a leitura por ID já mostra o texto novo?', async () => {
    const id = await existing('0')
    let oldById = 0
    let oldInList = 0
    for (let i = 1; i <= 20; i++) {
      const expected = md5(String(i))
      await api.updateNoteFile(id, { content: String(i) })
      if ((await api.getFile(id))?.md5Checksum !== expected) oldById++
      if ((await api.listFolderFiles([folder])).find((f) => f.id === id)?.md5Checksum !== expected) oldInList++
    }
    // The check before each write depends on this one.
    return [oldById === 0, { updates: 20, oldById, oldInList }]
  })

  await check('2.3 atualização abandonada: chega depois? quanto depois?', async () => {
    const id = await existing('0')
    const rounds = []
    for (const ms of CUTS) {
      const content = `corte ${ms}`
      fail({ kind: 'cut', ms })
      const answer = await attempt(api.updateNoteFile(id, { content }))
      const applied = await until(async () => (await api.getFile(id))?.md5Checksum === md5(content), 5000)
      rounds.push({ ms, answer, appliedAfter: applied.ms, misses: applied.misses })
    }
    return [null, rounds]
  })

  // ---------------- Between the check and the write ----------------

  await check('3.1 janela: o texto substituído fica no histórico? dá para baixar pela API?', async () => {
    const id = await existing('base')
    const seen = await api.getFile(id)
    const other = await api.updateNoteFile(id, { content: 'do B' })
    const after = await api.updateNoteFile(id, { content: 'do A' })
    const list = await lab.raw(`${DRIVE_API}/files/${id}/revisions?fields=revisions(id,md5Checksum,modifiedTime,keepForever)`)
    const revisions = list.status === 200 ? (JSON.parse(list.text) as { revisions: { id: string; md5Checksum: string }[] }).revisions : []
    const replaced = revisions.find((r) => r.md5Checksum === md5('do B'))
    const download = replaced ? await lab.raw(`${DRIVE_API}/files/${id}/revisions/${replaced.id}?alt=media`) : null
    return [null, {
      versions: [seen?.version, other.version, after.version],
      list: list.status,
      order: revisions.map((r) => ['base', 'do B', 'do A'].find((t) => md5(t) === r.md5Checksum) ?? '?'),
      download: download && { status: download.status, isTheText: download.text === 'do B', answer: download.status === 200 ? null : download.text.slice(0, 300) },
    }]
  })

  await check('3.2 If-Match na v3: a condição é aplicada?', async () => {
    const id = await existing('base')
    const read = await lab.raw(`${DRIVE_API}/files/${id}?fields=id,version`)
    const write = async (ifMatch: string) => {
      const url = `${UPLOAD}/v3/files/${id}?uploadType=media&fields=id`
      const answer = await lab.raw(url, { method: 'PATCH', body: `com ${ifMatch}`, headers: { 'Content-Type': 'text/plain', 'If-Match': ifMatch } }).then((r) => r.status, String)
      return { answer, written: (await api.downloadContent(id)) === `com ${ifMatch}` }
    }
    return [null, { etagOfRead: read.etag, wrong: await write('"errado"'), current: read.etag ? await write(read.etag) : 'sem etag' }]
  })

  await check('3.3 If-Match na v2, só para referência: a condição é aplicada?', async () => {
    const id = await existing('base')
    const etag = async () => (JSON.parse((await lab.raw(`https://www.googleapis.com/drive/v2/files/${id}?fields=etag`)).text) as { etag?: string }).etag ?? null
    const write = async (ifMatch: string, content: string) => {
      const answer = await lab.raw(`${UPLOAD}/v2/files/${id}?uploadType=media`, { method: 'PUT', body: content, headers: { 'Content-Type': 'text/plain', 'If-Match': ifMatch } }).then((r) => r.status, String)
      return { answer, written: (await api.downloadContent(id)) === content }
    }
    const old = await etag()
    if (!old) return [null, 'sem etag']
    await api.updateNoteFile(id, { content: 'do B' })
    const outdated = await write(old, 'com o antigo')
    const fresh = await etag()
    return [null, { changed: fresh !== old, outdated, current: await write(fresh!, 'com o atual') }]
  })

  // ---------------- The app's sync engine ----------------

  const scenario = async (name: string, run: (a: Awaited<ReturnType<Lab['device']>>, b: typeof a, files: () => ReturnType<typeof api.listFolderFiles>) => Promise<[boolean, unknown]>) =>
    check(name, async () => {
      const place = await lab.folder(name.slice(0, 3))
      const [a, b] = [await lab.device(place), await lab.device(place)]
      try {
        // Listings take a while to show everything.
        return await run(a, b, () => pause(5000).then(() => api.listFolderFiles([place])))
      } finally {
        await Promise.all([a.close(), b.close()])
      }
    })
  const create = (d: Awaited<ReturnType<Lab['device']>>, content: string) => d.notes.create({ title: 'Nota', content, accountId: 'lab' })

  await scenario('4.1 motor: criação com resposta perdida, outro dispositivo edita, repetição', async (a, b, files) => {
    const { id } = await create(a, 'primeiro')
    a.fail({ kind: 'drop' })
    const lost = (await a.sync()).status
    const seenByB = await until(async () => (await b.sync(), (await b.note(id)) !== undefined))
    await b.notes.updateContent(id, 'do B')
    await b.settle()
    const runs = await a.settle()
    const text = (await a.note(id))?.content
    const all = await files()
    return [text === 'do B' && all.length === 1 && all[0].md5Checksum === md5('do B'), { lost, seenByB, runs, text, files: all.length }]
  })

  await scenario('4.2 motor: o mesmo, com os dois alterados: conflito com as duas versões', async (a, b, files) => {
    const { id } = await create(a, 'primeiro')
    a.fail({ kind: 'drop' })
    await a.sync()
    await until(async () => (await b.sync(), (await b.note(id)) !== undefined))
    await b.notes.updateContent(id, 'do B')
    await b.settle()
    await a.notes.updateContent(id, 'do A')
    // Right after that, what Drive shows may still be what it had before.
    const { status, conflicts } = await a.retry()
    const here = await a.note(id)
    const all = await files()
    return [here?.content === 'do A' && here.conflict?.remoteContent === 'do B' && all.length === 1 && all[0].md5Checksum === md5('do B'), { status, conflicts, files: all.length }]
  })

  await scenario('4.3 motor: cinco criações perdidas, editadas e repetidas na hora', async (a, b, files) => {
    const rounds = []
    for (let i = 0; i < 5; i++) {
      const { id } = await create(a, 'primeiro')
      a.fail({ kind: 'drop' })
      await a.sync()
      await a.notes.updateContent(id, `final ${i}`)
      const runs = await a.settle()
      rounds.push({ id, runs, conflict: (await a.note(id))?.conflict != null })
    }
    const all = await files()
    const right = rounds.every((r, i) => r.runs !== null && !r.conflict && all.filter((f) => f.appProperties?.drivepadNoteId === r.id && f.md5Checksum === md5(`final ${i}`)).length === 1)
    await b.settle()
    return [right && all.length === 5 && (await b.notes.listActive()).length === 5, { runs: rounds.map((r) => r.runs), conflicts: rounds.filter((r) => r.conflict).length, files: all.length }]
  })

  await scenario('4.4 motor: atualizações perdidas em sequência, sem falso conflito', async (a, _b, files) => {
    const { id } = await create(a, 'base')
    await a.settle()
    for (const text of ['v1', 'v2', 'v3']) {
      await a.notes.updateContent(id, text)
      a.fail({ kind: 'drop' })
      await a.retry()
    }
    await a.notes.updateContent(id, 'final')
    const runs = await a.settle()
    const all = await files()
    const conflict = (await a.note(id))?.conflict != null
    return [!conflict && all.length === 1 && all[0].md5Checksum === md5('final'), { runs, conflict, files: all.length }]
  })

  await scenario('4.5 motor: envios interrompidos em momentos diferentes', async (a, b, files) => {
    const rounds = []
    for (const ms of CUTS) {
      const { id } = await create(a, 'primeiro')
      a.fail({ kind: 'cut', ms })
      await a.retry()
      await a.notes.updateContent(id, 'segundo')
      a.fail({ kind: 'cut', ms })
      await a.retry()
      await a.notes.updateContent(id, 'final')
      rounds.push({ ms, id, runs: await a.settle() })
    }
    await pause(5000)
    await a.settle()
    await b.settle()
    const all = await files()
    const data = []
    for (const { id, ...round } of rounds) {
      const own = all.filter((f) => f.appProperties?.drivepadNoteId === id)
      const [inA, inB] = [await a.note(id), await b.note(id)]
      data.push({ ...round, files: own.length, drive: own[0]?.md5Checksum === md5('final'), a: inA?.content, b: inB?.content, conflict: inA?.conflict != null })
    }
    return [data.every((r) => r.files === 1 && r.drive && r.a === 'final' && r.b === 'final' && !r.conflict), data]
  })

  await scenario('4.6 motor: nota excluída logo depois de uma criação perdida', async (a, _b, files) => {
    const { id } = await create(a, 'x')
    a.fail({ kind: 'drop' })
    await a.sync()
    await a.notes.remove(id)
    const runs = await a.settle()
    const all = await files()
    return [runs !== null && all.length === 1 && all[0].trashed, { runs, files: all.length, trashed: all[0]?.trashed }]
  })
  await scenario('4.7 motor: criação confirmada e nova sincronização na mesma hora', async (a, _b, files) => {
    // If the new file is not shown for a moment, the note must not be taken as deleted.
    const rounds = []
    for (let i = 0; i < 6; i++) {
      const { id } = await create(a, 'texto')
      await a.sync()
      if (i % 2) await a.notes.updateContent(id, 'texto, e mais')
      await a.sync()
      const note = await a.note(id)
      rounds.push({ waiting: note?.unseen != null, edited: i % 2 === 1, deleted: note?.deletedAt != null, conflict: note?.conflict?.kind ?? null })
      await a.settle(3)
    }
    return [rounds.every((r) => !r.deleted && !r.conflict), { rounds, files: (await files()).length }]
  })

  await scenario('4.8 motor: outro dispositivo grava entre a verificação e o envio: o texto dele vira cópia', async (a, b) => {
    const { id } = await create(a, 'base')
    await a.settle()
    await until(async () => (await b.sync(), (await b.note(id)) !== undefined))
    await b.notes.updateContent(id, 'do B')
    await a.notes.updateContent(id, 'do A')
    a.fail({ kind: 'before', run: () => b.settle() })
    const { conflicts } = await a.sync()
    await until(async () => (await b.sync(), (await b.note(id))?.content === 'do A'))
    const kept = (await b.revisions(id)).map((r) => r.content)
    return [(await b.note(id))?.content === 'do A' && kept.length === 1 && kept[0] === 'do B', { conflicts, inB: (await b.note(id))?.content, kept }]
  })
}
