import { ASSET_ID_KEY, DRIVE_API, UPLOAD_CHUNK_BYTES, type AssetDriveApi } from '@/services/google/driveClient'
import { DriveApiError } from '@/services/google/driveErrors'
import { bigPng } from '@/test/imageHarness'
import type { DriveFile } from '@/types/google'
import { md5 } from '@/utils/md5'
import { sha256 } from '@/utils/sha256'
import { pause, UPLOAD, type Lab } from './lab'

/**
 * `ok: null`: a measurement, with no right answer. `'inconclusive'`: the check could not be done as intended (it
 * says why); never a pass.
 */
export interface Result {
  name: string
  ok: boolean | null | 'inconclusive'
  data: unknown
}

type Outcome = [boolean | null | 'inconclusive', unknown]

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
  const check = async (name: string, run: () => Promise<Outcome>) => {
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

  await imageChecks(lab, check)
}

// ---------------- Images (docs/ARCHITECTURE.md §11.8) ----------------

const MB = 1024 * 1024

/** A valid PNG of about this size, its SHA-256 calculated here, and a new UUID. */
async function image(bytes: number, shade: number) {
  const data = bigPng(bytes, shade)
  return { blob: new Blob([data], { type: 'image/png' }), sha256: await sha256(data), size: data.length, assetId: crypto.randomUUID() }
}
type Image = Awaited<ReturnType<typeof image>>

/** All the parts of an upload already started, the way the app sends them. */
async function sendAll(api: AssetDriveApi, session: string, img: Image): Promise<DriveFile> {
  let from = 0
  for (let part = 0; part < 20; part++) {
    const answer = await api.sendAssetChunk(session, img.blob.slice(from, from + UPLOAD_CHUNK_BYTES), from, img.size)
    if ('done' in answer) return answer.done
    if (answer.received <= from) throw new Error(`o Drive diz ter ${answer.received} bytes depois de receber até ${from + UPLOAD_CHUNK_BYTES} (Range ilegível?)`)
    from = answer.received
  }
  throw new Error('o envio não terminou')
}

type Check = (name: string, run: () => Promise<Outcome>) => Promise<void>
type ImageDevice = Awaited<ReturnType<Lab['imageDevice']>>

async function imageChecks(lab: Lab, check: Check) {
  const { api } = lab.client()
  let place: string | null = null
  const imagesFolder = async () => (place ??= await lab.folder('5 imagens'))
  const start = async (id: string, img: Image) =>
    api.startAssetUpload(await imagesFolder(), { id, assetId: img.assetId, sha256: img.sha256, mime: 'image/png', size: img.size })
  /** From 5.1, for 5.4. */
  let first: { id: string; sha256: string } | null = null

  await check('5.1 generateIds + envio resumable com o ID reservado; endereço (Location) legível', async () => {
    const img = await image(200 * 1024, 1)
    const [id] = await api.generateIds(1)
    // Throws "não informou o endereço de envio" if the browser cannot read Location.
    const session = await start(id, img)
    const answer = await api.sendAssetChunk(session, img.blob, 0, img.size)
    const done = 'done' in answer ? answer.done : null
    if (done?.id === id) first = { id, sha256: img.sha256 }
    return [done?.id === id, { location: true, finished: done !== null, sameId: done?.id === id }]
  })

  await check('5.2 imagem de 3 MB em duas partes: Range legível no 308, consulta do andamento, e o resto', async () => {
    const img = await image(3 * MB, 2)
    const [id] = await api.generateIds(1)
    const session = await start(id, img)
    const part = await api.sendAssetChunk(session, img.blob.slice(0, UPLOAD_CHUNK_BYTES), 0, img.size)
    const asked = await api.askAssetUpload(session, img.size)
    const received = 'received' in part ? part.received : 'terminou cedo'
    const told = 'received' in asked ? asked.received : 'terminou cedo'
    // Sent anyway: if it finishes the file, Drive had the first part, and only the page could not read Range.
    const rest = await api.sendAssetChunk(session, img.blob.slice(UPLOAD_CHUNK_BYTES), UPLOAD_CHUNK_BYTES, img.size)
    const done = 'done' in rest ? rest.done : null
    const right = received === UPLOAD_CHUNK_BYTES && told === UPLOAD_CHUNK_BYTES && done?.id === id
    return [right, { sent: UPLOAD_CHUNK_BYTES, received, told, finished: done !== null, sameId: done?.id === id, rangeUnreadable: received === 0 && done !== null }]
  })

  await check('5.3 sha256Checksum: vem na resposta final? é igual ao SHA-256 calculado aqui?', async () => {
    const rounds = []
    for (const [bytes, shade] of [[50 * 1024, 3], [3 * MB, 4]]) {
      const img = await image(bytes, shade)
      const [id] = await api.generateIds(1)
      const done = await sendAll(api, await start(id, img), img)
      const inAnswer = done.sha256Checksum ?? null
      const later = inAnswer ? null : await until(async () => !!(await api.getAssetFile(id))?.sha256Checksum)
      const read = await api.getAssetFile(id)
      rounds.push({
        bytes: img.size,
        inAnswer: inAnswer !== null,
        // null: not there after 15 s.
        afterMs: later ? later.ms : 0,
        equal: read?.sha256Checksum === img.sha256 && (inAnswer === null || inAnswer === img.sha256),
        size: read?.size === String(img.size),
      })
    }
    return [rounds.every((r) => r.afterMs !== null && r.equal && r.size), rounds]
  })

  await check('5.4 ID reservado já em uso: o Drive recusa no início ou na última parte? nada é substituído', async () => {
    if (!first) return ['inconclusive', { motivo: 'depende da 5.1, que não passou' }]
    const other = await image(100 * 1024, 5)
    let at = 'aceito até o fim'
    let status: number | string = 200
    try {
      const session = await start(first.id, other)
      try {
        await api.sendAssetChunk(session, other.blob, 0, other.size)
      } catch (error) {
        at = 'na última parte'
        status = statusOf(error)
      }
    } catch (error) {
      at = 'no início'
      status = statusOf(error)
    }
    await pause(5000)
    const read = await api.getAssetFile(first.id)
    const newFiles = (await api.listAssetFiles([await imagesFolder()])).filter((f) => f.appProperties?.[ASSET_ID_KEY] === other.assetId).length
    const unchanged = read?.sha256Checksum === first.sha256
    return [status === 409 && unchanged && newFiles === 0, { at, status, unchanged, newFiles }]
  })

  // ---- The app's engine of images, with its database, on a folder of the test ----

  const engine = (name: string, run: (d: ImageDevice) => Promise<Outcome>) =>
    check(name, async () => {
      const d = await lab.imageDevice(await lab.folder(name.slice(0, 3)))
      try {
        return await run(d)
      } finally {
        await d.close()
      }
    })

  await engine('5.5 motor: imagem de 5 MB em 3 partes, conferida pelo SHA-256 do Drive', async (d) => {
    const asset = await d.addImage(bigPng(5 * MB, 6))
    const result = await d.run()
    const parts = d.log.filter((l) => l.kind === 'part')
    const record = await d.record(asset.id)
    const files = await filesOf(d, asset.id)
    const right = result.status === 'ok' && result.uploaded === 1 && parts.length === 3 && record?.status === 'synced' && files.length === 1 && files[0].sha256Checksum === asset.sha256
    return [right, { status: result.status, parts: parts.map((p) => ({ from: p.from, status: p.status, range: p.range })), synced: record?.status === 'synced', files: files.length, sameSha: files[0]?.sha256Checksum === asset.sha256 }]
  })

  await engine('5.6 motor: a rede cai no meio, com a aba aberta: continua do byte certo, na mesma sessão', async (d) => {
    const asset = await d.addImage(bigPng(5 * MB, 7))
    // The start and the first part go; the second part and the question after it find no network.
    d.fail({ kind: 'pass' }, { kind: 'pass' }, { kind: 'offline' }, { kind: 'offline' })
    const cut = await d.run()
    const mark = d.log.length
    const runs = await d.settle(asset.id)
    const after = d.log.slice(mark)
    const asked = after.find((l) => l.kind === 'ask')
    const resumedFrom = after.find((l) => l.kind === 'part')?.from ?? null
    const starts = d.log.filter((l) => l.kind === 'start').length
    const files = await filesOf(d, asset.id)
    const record = await d.record(asset.id)
    const right = cut.status === 'offline' && runs !== null && starts === 1 && asked?.status === 308 && resumedFrom === UPLOAD_CHUNK_BYTES && files.length === 1 && files[0].id === record?.driveFileId
    return [right, { cut: cut.status, runs, starts, asked: asked && { status: asked.status, range: asked.range }, resumedFrom, files: files.length }]
  })

  await engine('5.7 motor: a resposta da última parte se perde: nenhuma cópia', async (d) => {
    const asset = await d.addImage(bigPng(3 * MB, 8))
    // The last part arrives and its answer is lost; the question after it finds no network.
    d.fail({ kind: 'pass' }, { kind: 'pass' }, { kind: 'drop' }, { kind: 'offline' })
    const cut = await d.run()
    const reserved = (await d.record(asset.id))?.reservedDriveId
    const runs = await d.settle(asset.id)
    const files = await filesOf(d, asset.id)
    const record = await d.record(asset.id)
    const starts = d.log.filter((l) => l.kind === 'start').map((l) => l.status)
    const right = runs !== null && files.length === 1 && files[0].id === reserved && record?.driveFileId === reserved && files[0].sha256Checksum === asset.sha256
    return [right, { cut: cut.status, runs, starts, files: files.length, reservedId: files[0]?.id === reserved }]
  })

  await engine('5.8 motor: aba fechada no meio (simulado): ID reservado consultado antes, novo envio com o mesmo ID', async (d) => {
    const asset = await d.addImage(bigPng(5 * MB, 9))
    d.fail({ kind: 'pass' }, { kind: 'pass' }, { kind: 'offline' }, { kind: 'offline' })
    await d.run()
    const before = await d.record(asset.id)
    // As a closed tab leaves it: "uploading", and nothing of the page's memory.
    await d.db.assetFiles.update(['lab', asset.id], { status: 'uploading' })
    d.reopen()
    const mark = d.log.length
    const runs = await d.settle(asset.id)
    return closedTabOutcome(d, asset.id, asset.sha256, before?.reservedDriveId ?? null, d.log.slice(mark), runs)
  })
}

/** What a closed tab must lead to: the reserved ID looked at first, then the whole image under it, once. */
async function closedTabOutcome(d: ImageDevice, assetId: string, sha: string, reserved: string | null, after: ImageDevice['log'], runs: number | null): Promise<Outcome> {
  const lookedAt = after.findIndex((l) => l.kind === 'get' && l.fileId === reserved)
  const started = after.findIndex((l) => l.kind === 'start')
  const firstPart = after.find((l) => l.kind === 'part')?.from ?? null
  const files = await filesOf(d, assetId)
  const record = await d.record(assetId)
  const lookedFirst = lookedAt !== -1 && (started === -1 || lookedAt < started)
  const right = reserved !== null && runs !== null && lookedFirst && files.length === 1 && files[0].id === reserved && files[0].sha256Checksum === sha && record?.status === 'synced'
  return [right, { runs, lookedAtReservedFirst: lookedFirst, newUpload: started !== -1, firstPart, files: files.length, sameId: files[0]?.id === reserved, sameSha: files[0]?.sha256Checksum === sha }]
}

/** The files of an image in the folder of images of a test device, after a wait (a listing lags behind). */
async function filesOf(d: ImageDevice, assetId: string) {
  const folderId = (await d.db.driveAccounts.get('lab'))?.assetsFolder?.folderId
  if (!folderId) return []
  await pause(5000)
  return (await d.api.listAssetFiles([folderId])).filter((f) => f.appProperties?.[ASSET_ID_KEY] === assetId)
}

// ---------------- 5.9: a tab really closed (manual, in two steps) ----------------

export const CLOSED_TAB = 'drive-check-aba-fechada'
/** What the second step needs. Only IDs of the test folders, on this computer; never in the results. */
interface ClosedTab {
  root: string
  place: string
  assetId: string
  sha256: string
}
export const CLOSED_TAB_NAME = '5.9 (manual) aba fechada de verdade durante o envio, e reaberta'

export function pendingClosedTab(): ClosedTab | null {
  const saved = localStorage.getItem(CLOSED_TAB)
  return saved ? (JSON.parse(saved) as ClosedTab) : null
}

/** Step 1: an upload slow enough to close the tab in the middle. If the page is still here at the end, it was not. */
export async function startClosedTab(lab: Lab, say: (text: string) => void, report: (result: Result) => void) {
  const root = await lab.folder('DrivePad: teste de aba fechada (pode apagar)')
  const place = await lab.folder('5.9')
  const d = await lab.imageDevice(place, { name: CLOSED_TAB, slowParts: 5000 })
  const asset = await d.addImage(bigPng(8 * MB, 10))
  localStorage.setItem(CLOSED_TAB, JSON.stringify({ root, place, assetId: asset.id, sha256: asset.sha256 } satisfies ClosedTab))
  say('Enviando uma imagem de 8 MB em partes de 2 MB, devagar (cerca de 25 s). Espere o aviso para fechar a aba.')
  const watch = setInterval(() => {
    if (d.log.some((l) => l.kind === 'part' && l.status === 308)) {
      say('A primeira parte chegou ao Drive. FECHE ESTA ABA AGORA (Ctrl+W), antes que o envio termine. Depois abra a página de novo.')
    }
  }, 200)
  const result = await d.run()
  clearInterval(watch)
  localStorage.removeItem(CLOSED_TAB)
  await d.close()
  report({ name: CLOSED_TAB_NAME, ok: 'inconclusive', data: { motivo: 'a aba não foi fechada antes de o envio terminar', status: result.status } })
}

/** Step 2, in the page opened again: the same database, and no upload address. */
export async function finishClosedTab(lab: Lab, report: (result: Result) => void) {
  const state = pendingClosedTab()
  if (!state) return
  const d = await lab.imageDevice(state.place, { name: CLOSED_TAB })
  try {
    const assetsFolder = (await d.db.driveAccounts.get('lab'))?.assetsFolder?.folderId
    lab.adopt({ root: state.root, others: [state.place, ...(assetsFolder ? [assetsFolder] : [])] })
    const before = await d.record(state.assetId)
    if (!before?.reservedDriveId || before.status === 'synced') {
      const motivo = before ? 'o envio já tinha terminado quando a aba foi fechada' : 'o registro da imagem não foi encontrado'
      report({ name: CLOSED_TAB_NAME, ok: 'inconclusive', data: { motivo, status: before?.status ?? null } })
      return
    }
    const runs = await d.settle(state.assetId)
    const [ok, data] = await closedTabOutcome(d, state.assetId, state.sha256, before.reservedDriveId, d.log, runs)
    report({ name: CLOSED_TAB_NAME, ok, data: { statusWhenReopened: before.status, ...(data as object) } })
  } catch (error) {
    report({ name: CLOSED_TAB_NAME, ok: false, data: { threw: String(error).slice(0, 300) } })
  } finally {
    localStorage.removeItem(CLOSED_TAB)
    await d.close()
  }
}
