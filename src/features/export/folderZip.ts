import { ASSET_SCHEME, findAssetReferences } from '@/features/assets/assetReferences'
import { folderIdOf, subtreeIds } from '@/features/folders/folderRules'
import { extensionOf, formatOf } from '@/features/notes/noteRules'
import type { Asset } from '@/types/asset'
import type { Folder } from '@/types/folder'
import type { Note } from '@/types/note'

/**
 * A folder of DrivePad as a ZIP: its notes and subfolders as files and folders, and the images they show in an
 * `Assets` folder at its root, with the notes pointing to them by relative paths.
 *
 * Only reads, and only what is on this device: nothing is written anywhere, and Drive is never asked. An image
 * that is not here is told before any ZIP is made (`ZipPlan.missing`); the ZIP is made without it only if the
 * user says so, and then says so itself (`MISSING_REPORT`).
 */

export interface ZipSources {
  folders: { listActive(): Promise<Folder[]> }
  notes: { listActive(): Promise<Note[]> }
  assets: { getMany(ids: readonly string[]): Promise<Map<string, Asset>>; getBlob(id: string): Promise<Blob | undefined> }
}

export interface MissingImage {
  /** Path of the note in the ZIP, from the exported folder (`Projetos/Projeto A.md`). */
  note: string
  /** Its description in the note. */
  alt: string
  reason: 'not-here' | 'damaged'
}

type Entry =
  | { type: 'folder'; path: string; mtime: number }
  | { type: 'text'; path: string; text: string; mtime: number | null }
  | { type: 'image'; path: string; blob: Blob; mtime: number | null }

export interface ZipPlan {
  /** `DrivePad-Documentos.zip` */
  fileName: string
  folderName: string
  entries: Entry[]
  missing: MissingImage[]
  /** Where `MISSING_REPORT` goes, if the ZIP is made without them (a name no note of the folder has). */
  reportPath: string
  notes: number
  images: number
}

export interface ZipProgress {
  done: number
  total: number
}

export const ASSETS_FOLDER = 'Assets'
export const MISSING_REPORT = 'Imagens ausentes.txt'

const IMAGE_EXTENSION: Record<string, string> = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif' }

// ---------- Names ----------

const RESERVED = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])$/i
const NAME_MAX = 120

/**
 * A name every system can create, as close as possible to the one given: only what Windows, macOS or Linux
 * refuse is changed (`/ \ : * ? " < > |`, control characters, a final dot or space, `CON`, `NUL`…).
 */
export function safeName(name: string, fallback: string): string {
  let safe = name
    .normalize('NFC')
    // oxlint-disable-next-line no-control-regex
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '_')
    .trim()
    .replace(/[. ]+$/, '')
  if (safe.length > NAME_MAX) safe = safe.slice(0, NAME_MAX).trim()
  if (!safe || /^\.+$/.test(safe)) safe = fallback
  return RESERVED.test(safe.split('.')[0]) ? `${safe.replace(/^([^.]*)/, '$1_')}` : safe
}

/** The names in one folder of the ZIP. Two names that a system without case could take for one are not given twice. */
class Names {
  private readonly taken = new Set<string>()
  claim(base: string, extension = ''): string {
    for (let n = 1; ; n++) {
      const name = n === 1 ? `${base}${extension}` : `${base} ${n}${extension}`
      const key = name.normalize('NFC').toLowerCase()
      if (this.taken.has(key)) continue
      this.taken.add(key)
      return name
    }
  }
}

// ---------- Plan ----------

/** In the order a person would read them, and the same every time: who gets "2" in a clash does not change. */
const byName = <T>(name: (item: T) => string, ...then: ((item: T) => string | number)[]) => (a: T, b: T) => {
  const order = name(a).localeCompare(name(b), 'pt-BR', { sensitivity: 'base', numeric: true })
  if (order !== 0) return order
  for (const key of then) if (key(a) !== key(b)) return key(a) < key(b) ? -1 : 1
  return 0
}

/** A path in a Markdown link: what would end or break the address is escaped, nothing else (accents stay). */
const linkPath = (segments: string[]) =>
  segments.map((s) => s.replace(/[\s()<>%#?\\[\]]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`)).join('/')

/**
 * What the ZIP will hold, worked out from what is stored, before anything is read or packed. Null when the folder
 * is not there (any more).
 */
export async function planFolderZip(folderId: string, sources: ZipSources): Promise<ZipPlan | null> {
  const [folders, notes] = await Promise.all([sources.folders.listActive(), sources.notes.listActive()])
  const top = folders.find((f) => f.id === folderId)
  if (!top) return null
  const inside = new Set(subtreeIds(folders, folderId))
  const rootName = safeName(top.name, 'Pasta')

  const entries: Entry[] = []
  /** Where each folder went in the ZIP, from the exported one (which is `[]`). */
  const pathOf = new Map<string, string[]>([[folderId, []]])
  const namesIn = new Map<string, Names>()
  const names = (id: string) => namesIn.get(id) ?? namesIn.set(id, new Names()).get(id)!
  const full = (segments: string[]) => [rootName, ...segments].join('/')

  entries.push({ type: 'folder', path: `${rootName}/`, mtime: top.updatedAt })
  // Parents before children, so that every folder has its path when its subfolders get theirs.
  const queue = [folderId]
  for (const parentId of queue) {
    const children = folders.filter((f) => f.parentId === parentId && inside.has(f.id)).sort(byName((f) => f.name, (f) => f.createdAt, (f) => f.id))
    for (const child of children) {
      const path = [...pathOf.get(parentId)!, names(parentId).claim(safeName(child.name, 'Pasta'))]
      pathOf.set(child.id, path)
      entries.push({ type: 'folder', path: `${full(path)}/`, mtime: child.updatedAt })
      queue.push(child.id)
    }
  }

  const included = notes
    .filter((n) => inside.has(folderIdOf(n) ?? ''))
    .sort(byName((n) => `${n.title}${extensionOf(n)}`, (n) => n.createdAt, (n) => n.id))
  const placed = included.map((note) => {
    const at = folderIdOf(note)!
    const extension = safeName(extensionOf(note), '').replace(/^([^.])/, '.$1')
    const name = names(at).claim(safeName(note.title, 'Sem título'), extension)
    return { note, dir: pathOf.get(at)!, name }
  })

  // Images: only those the included notes show, each once, in the order they first appear.
  const references = placed.map((p) => (formatOf(p.note) === 'markdown' ? findAssetReferences(p.note.content) : []))
  const ids = [...new Set(references.flat().map((r) => r.assetId))]
  const known = ids.length > 0 ? await sources.assets.getMany(ids) : new Map<string, Asset>()
  const assetsDir = ids.length > 0 ? names(folderId).claim(ASSETS_FOLDER) : ASSETS_FOLDER
  const assetNames = new Names()
  const imageAt = new Map<string, string>()
  const unavailable = new Map<string, MissingImage['reason']>()
  const images: Entry[] = []
  for (const id of ids) {
    const asset = known.get(id)
    const blob = await sources.assets.getBlob(id)
    const mime = asset?.mime ?? blob?.type ?? ''
    const original = asset?.originalName?.replace(/\.[^.]*$/, '') ?? ''
    const name = assetNames.claim(safeName(original, 'imagem'), IMAGE_EXTENSION[mime] ?? '')
    imageAt.set(id, name)
    if (!blob) unavailable.set(id, 'not-here')
    // Cut short or not an image: not given as one (the editor shows it as broken, too).
    else if (blob.size === 0 || (asset && blob.size !== asset.size) || !IMAGE_EXTENSION[mime]) unavailable.set(id, 'damaged')
    else images.push({ type: 'image', path: full([assetsDir, name]), blob, mtime: asset?.createdAt ?? null })
  }

  const missing: MissingImage[] = []
  placed.forEach(({ note, dir, name }, i) => {
    let text = note.content
    // From the end, so that what is before keeps its place.
    for (const ref of [...references[i]].reverse()) {
      const start = text.indexOf(ASSET_SCHEME, ref.altTo)
      const end = start + /^[^\s()<>]*/.exec(text.slice(start))![0].length
      const target = linkPath([...dir.map(() => '..'), assetsDir, imageAt.get(ref.assetId)!])
      text = `${text.slice(0, start)}${target}${text.slice(end)}`
      const reason = unavailable.get(ref.assetId)
      if (reason) missing.unshift({ note: [...dir, name].join('/'), alt: ref.alt, reason })
    }
    entries.push({ type: 'text', path: full([...dir, name]), text, mtime: note.updatedAt })
  })
  // Notes in order, then each one's images in order (unshift above put them back in it).
  missing.sort(byName((m) => m.note))
  const reportPath = full([missing.length > 0 ? names(folderId).claim(MISSING_REPORT.replace(/\.txt$/, ''), '.txt') : MISSING_REPORT])

  if (images.length > 0) entries.push({ type: 'folder', path: `${full([assetsDir])}/`, mtime: Date.now() }, ...images)
  return { fileName: `DrivePad-${rootName}.zip`, folderName: rootName, entries, missing, reportPath, notes: placed.length, images: images.length }
}

/** What the ZIP says about the images it could not bring (only when the user chose to make it without them). */
export function missingReport(missing: readonly MissingImage[]): string {
  const lines = missing.map((m) => `- ${m.note}: ${m.alt ? `“${m.alt}”` : 'imagem sem descrição'}${m.reason === 'damaged' ? ' (danificada neste dispositivo)' : ''}`)
  return [
    'Estas imagens não estavam disponíveis neste dispositivo quando o ZIP foi gerado e não foram incluídas.',
    'As anotações apontam para onde elas estariam, na pasta de imagens.',
    '',
    ...lines,
    '',
  ].join('\r\n')
}

// ---------- Packing ----------

const aborted = () => new DOMException('A exportação foi cancelada.', 'AbortError')
/** Lets the page draw (progress) and take a click (Cancel) at least this often. */
const FRAME_MS = 50
/** Inside what a ZIP date can say (1980–2099); otherwise the time it is made. */
const zipTime = (time: number | null) => (time !== null && time >= Date.UTC(1980, 1, 1) && time < Date.UTC(2099, 0, 1) ? time : Date.now())

/**
 * The ZIP of a plan. Text is compressed; images, already compressed, are stored as they are, byte for byte,
 * read a piece at a time. Throws an `AbortError` once `signal` is aborted, and when an image is no longer what it was.
 */
export async function packFolderZip(
  plan: ZipPlan,
  { signal, onProgress, withMissingReport = false }: { signal?: AbortSignal; onProgress?(progress: ZipProgress): void; withMissingReport?: boolean } = {},
): Promise<Blob> {
  if (plan.missing.length > 0 && !withMissingReport) throw new Error('Há imagens ausentes: o ZIP só é feito sem elas se isso for pedido.')
  const { Zip, ZipDeflate, ZipPassThrough } = await import('fflate')
  const chunks: Uint8Array[] = []
  let failure: Error | null = null
  let finished = false
  const zip = new Zip((error, chunk, final) => {
    if (error) failure = error
    else {
      chunks.push(chunk)
      finished ||= final
    }
  })
  const entries: Entry[] = withMissingReport && plan.missing.length > 0
    ? [...plan.entries, { type: 'text', path: plan.reportPath, text: missingReport(plan.missing), mtime: null }]
    : plan.entries
  const total = entries.filter((e) => e.type !== 'folder').length
  let done = 0
  let frame = performance.now()
  const check = () => {
    if (signal?.aborted) throw aborted()
    if (failure) throw failure
  }
  const breathe = async () => {
    if (performance.now() - frame < FRAME_MS) return
    await new Promise((resolve) => setTimeout(resolve, 0))
    frame = performance.now()
  }

  try {
    onProgress?.({ done, total })
    for (const entry of entries) {
      check()
      if (entry.type === 'folder') {
        const file = new ZipPassThrough(entry.path)
        file.mtime = zipTime(entry.mtime)
        zip.add(file)
        file.push(new Uint8Array(0), true)
        continue
      }
      if (entry.type === 'text') {
        const file = new ZipDeflate(entry.path, { level: 6 })
        file.mtime = zipTime(entry.mtime)
        zip.add(file)
        file.push(new TextEncoder().encode(entry.text), true)
      } else {
        const file = new ZipPassThrough(entry.path)
        file.mtime = zipTime(entry.mtime)
        zip.add(file)
        const reader = entry.blob.stream().getReader()
        let size = 0
        try {
          for (;;) {
            const { done: end, value } = await reader.read()
            check()
            if (end) break
            size += value.length
            file.push(value)
          }
        } catch (error) {
          await reader.cancel().catch(() => {})
          throw error
        }
        if (size !== entry.blob.size) throw new Error(`A imagem ${entry.path} não pôde ser lida inteira.`)
        file.push(new Uint8Array(0), true)
      }
      onProgress?.({ done: ++done, total })
      await breathe()
    }
    check()
    zip.end()
    check()
    if (!finished) throw new Error('O ZIP não foi concluído.')
    return new Blob(chunks as BlobPart[], { type: 'application/zip' })
  } catch (error) {
    zip.terminate()
    chunks.length = 0
    throw error
  }
}
