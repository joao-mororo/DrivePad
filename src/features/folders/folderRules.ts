import { sanitizeTitle, TITLE_MAX_LENGTH, validateTitle } from '@/features/notes/noteRules'
import type { Folder } from '@/types/folder'
import type { Note } from '@/types/note'

/**
 * Pure rules of the folder hierarchy. No I/O, and no recursion: a very deep
 * tree must not overflow the stack.
 */

export const FOLDER_NAME_MAX_LENGTH = TITLE_MAX_LENGTH
/** Google Drive refuses hierarchies deeper than 100 levels; DrivePad's own folder may not be at the top. */
export const FOLDER_MAX_DEPTH = 50
export const ROOT_LABEL = 'Raiz'
const DEFAULT_FOLDER_NAME = 'Pasta'

type Node = Pick<Folder, 'id' | 'parentId'>
type Named = Pick<Folder, 'id' | 'name' | 'parentId'>

export type FolderResult<T> = { ok: true; value: T } | { ok: false; error: string }

const key = (name: string) => name.normalize('NFC').toLocaleLowerCase()
const byName = new Intl.Collator('pt-BR', { numeric: true, sensitivity: 'base' })
export const compareFolders = (a: Pick<Folder, 'id' | 'name'>, b: Pick<Folder, 'id' | 'name'>) =>
  byName.compare(a.name, b.name) || (a.id < b.id ? -1 : 1)

/** Folder a note is in; null = root. Notes from before folders have no field at all. */
export const folderIdOf = (note: Pick<Note, 'folderId'>): string | null => note.folderId ?? null

/** Local name for a Drive folder (renamed there with characters the app does not use, for instance). */
export const folderNameFromRemote = (name: string) => sanitizeTitle(name.replace(/\.+$/, '')) || DEFAULT_FOLDER_NAME

export function validateFolderName(raw: string, siblingNames: readonly string[]): FolderResult<string> {
  const checked = validateTitle(raw, [])
  if (!checked.ok) return checked
  if (siblingNames.some((n) => key(n) === key(checked.title))) {
    return { ok: false, error: 'Já existe uma pasta com esse nome neste local.' }
  }
  return { ok: true, value: checked.title }
}

/** `base`, or `base 2`, `base 3`… so that it does not clash with its siblings. */
export function uniqueFolderName(base: string, siblingNames: readonly string[]): string {
  const taken = new Set(siblingNames.map(key))
  if (!taken.has(key(base))) return base
  for (let n = 2; ; n++) {
    const candidate = `${base} ${n}`
    if (!taken.has(key(candidate))) return candidate
  }
}

export function siblingsOf<T extends Named>(folders: readonly T[], parentId: string | null, exceptId?: string): T[] {
  return folders.filter((f) => f.parentId === parentId && f.id !== exceptId)
}

export function childrenByParent<T extends Node>(folders: readonly T[]): Map<string | null, T[]> {
  const map = new Map<string | null, T[]>()
  for (const folder of folders) {
    const list = map.get(folder.parentId)
    if (list) list.push(folder)
    else map.set(folder.parentId, [folder])
  }
  return map
}

/** The folder and everything below it, parents before children. Safe on inconsistent (cyclic) data. */
export function subtreeIds(folders: readonly Node[], rootId: string): string[] {
  const children = childrenByParent(folders)
  const seen = new Set([rootId])
  // A Set iterates over what is added to it meanwhile.
  for (const id of seen) for (const child of children.get(id) ?? []) seen.add(child.id)
  return [...seen]
}

/** From the top folder down to `id` itself. Empty for the root. */
export function ancestryOf<T extends Node>(folders: ReadonlyMap<string, T>, id: string | null): T[] {
  const chain: T[] = []
  const seen = new Set<string>()
  for (let at = id; at !== null && !seen.has(at); ) {
    seen.add(at)
    const folder = folders.get(at)
    if (!folder) break
    chain.push(folder)
    at = folder.parentId
  }
  return chain.reverse()
}

/** "Estudos / Bíblia", or "Raiz". */
export function folderPath(folders: ReadonlyMap<string, Named>, id: string | null): string {
  return ancestryOf(folders, id).map((f) => f.name).join(' / ') || ROOT_LABEL
}

/**
 * Where a note is, as the sidebar shows it: in the root when its folder cannot be reached (a folder
 * on the way is gone or has not arrived yet, or they form a cycle), never part of a path as if it were all.
 */
export function notePath(folders: ReadonlyMap<string, Named>, note: Pick<Note, 'folderId'>): string {
  const id = folderIdOf(note)
  return folderPath(folders, ancestryOf(folders, id)[0]?.parentId === null ? id : null)
}

export const byId = <T extends { id: string }>(items: readonly T[]): Map<string, T> => new Map(items.map((i) => [i.id, i]))

/** Every folder with its depth (0 = directly in the root), parents always before children. Folders in a cycle are left out. */
export function withDepth<T extends Node>(folders: readonly T[]): { folder: T; depth: number }[] {
  const children = childrenByParent(folders)
  const rows = (children.get(null) ?? []).map((folder) => ({ folder, depth: 0 }))
  for (const row of rows) {
    for (const child of children.get(row.folder.id) ?? []) rows.push({ folder: child, depth: row.depth + 1 })
  }
  return rows
}

/** Accounts never mix: something that syncs with one account cannot go into another account's folder. */
export function accountsCompatible(itemAccount: string | null, folderAccount: string | null): boolean {
  return itemAccount === null || folderAccount === null || itemAccount === folderAccount
}

const OTHER_ACCOUNT = 'Esse destino pertence a outra conta Google.'

/** Why the note cannot go there, or null if it can. */
export function noteMoveError(
  note: Pick<Note, 'folderId' | 'accountId'>,
  targetId: string | null,
  folders: ReadonlyMap<string, Folder>,
): string | null {
  if (folderIdOf(note) === targetId) return 'A anotação já está aqui.'
  if (targetId === null) return null
  // The whole chain counts: it is linked together when a synced item arrives.
  const chain = ancestryOf(folders, targetId)
  if (chain.length === 0) return 'A pasta de destino não existe mais.'
  return chain.every((f) => accountsCompatible(note.accountId, f.accountId)) ? null : OTHER_ACCOUNT
}

/** Why the folder cannot go there, or null if it can. `all`: every live folder. */
export function folderMoveError(folder: Folder, targetId: string | null, all: ReadonlyMap<string, Folder>): string | null {
  if (targetId === folder.id) return 'Uma pasta não pode ir para dentro dela mesma.'
  if (folder.parentId === targetId) return 'A pasta já está aqui.'
  const chain = ancestryOf(all, targetId)
  if (targetId !== null) {
    if (chain.length === 0) return 'A pasta de destino não existe mais.'
    if (chain.some((f) => f.id === folder.id)) return 'Uma pasta não pode ir para dentro de uma subpasta dela.'
    if (!chain.every((f) => accountsCompatible(folder.accountId, f.accountId))) return OTHER_ACCOUNT
  }
  const list = [...all.values()]
  if (siblingsOf(list, targetId, folder.id).some((f) => key(f.name) === key(folder.name))) {
    return 'Já existe uma pasta com esse nome nesse destino.'
  }
  if (chain.length + heightOf(list, folder.id) > FOLDER_MAX_DEPTH) return tooDeep
  return null
}

export const tooDeep = `As pastas podem ter no máximo ${FOLDER_MAX_DEPTH} níveis.`

/** Levels in the folder's subtree, itself included. */
function heightOf(folders: readonly Node[], id: string): number {
  const children = childrenByParent(folders)
  let height = 0
  const seen = new Set<string>()
  for (let level = [id]; level.length > 0; height++) {
    level = level.flatMap((at) => (children.get(at) ?? []).map((c) => c.id)).filter((c) => !seen.has(c) && seen.add(c))
  }
  return height
}

/**
 * Makes a set of live folders a valid tree again, after changes from another
 * device were combined with pending ones from here:
 * - a cycle is undone by dropping the moves made here and not sent yet (Drive's
 *   own hierarchy never has cycles);
 * - a folder whose parent is gone goes to the root;
 * - siblings with the same name: one is renamed, the same one on every device.
 * Changes the given objects.
 */
export function repairHierarchy(folders: readonly Folder[]): void {
  const map = byId(folders)
  for (const start of folders) {
    let cycle = cycleFrom(map, start)
    while (cycle) {
      const moved = cycle.filter((f) => f.parentId !== f.syncedParentId || f.driveFolderId === null)
      // Without a local move to undo (should not happen), break the cycle at a fixed place.
      if (moved.length === 0) cycle.sort((a, b) => (a.id < b.id ? -1 : 1))[0].parentId = null
      for (const folder of moved) folder.parentId = folder.driveFolderId === null ? null : folder.syncedParentId
      cycle = cycleFrom(map, start)
    }
  }
  for (const folder of folders) {
    if (folder.parentId === null) continue
    const parent = map.get(folder.parentId)
    if (!parent || (folder.accountId !== null && parent.accountId !== folder.accountId)) folder.parentId = null
  }
  for (const siblings of childrenByParent(folders.filter((f) => f.accountId !== null)).values()) {
    // Who is already in Drive keeps the name; then the smaller ID, the same choice everywhere.
    siblings.sort((a, b) => Number(a.driveFolderId === null) - Number(b.driveFolderId === null) || (a.id < b.id ? -1 : 1))
    const names = siblings.map((f) => f.name)
    const seen = new Map<string | null, Set<string>>()
    siblings.forEach((folder) => {
      const taken = seen.get(folder.accountId) ?? new Set<string>()
      seen.set(folder.accountId, taken)
      if (taken.has(key(folder.name))) {
        folder.name = uniqueFolderName(folder.name, names)
        names.push(folder.name)
      }
      taken.add(key(folder.name))
    })
  }
}

function cycleFrom(map: ReadonlyMap<string, Folder>, start: Folder): Folder[] | null {
  const path: Folder[] = []
  const position = new Map<string, number>()
  for (let at: Folder | undefined = start; at; at = at.parentId === null ? undefined : map.get(at.parentId)) {
    const seenAt = position.get(at.id)
    if (seenAt !== undefined) return path.slice(seenAt)
    position.set(at.id, path.length)
    path.push(at)
  }
  return null
}
