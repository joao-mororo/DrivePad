import type { Folder } from '@/types/folder'
import type { Note } from '@/types/note'
import { childrenByParent, compareFolders, folderIdOf, withDepth } from './folderRules'

export type TreeRow =
  | {
      type: 'folder'
      folder: Folder
      depth: number
      expanded: boolean
      /** Notes in it and in its subfolders. */
      count: number
      hasChildren: boolean
      /** Collapsed, with the open note somewhere inside. */
      holdsActive: boolean
    }
  | { type: 'note'; note: Note; depth: number }

/**
 * The visible rows of the sidebar, top to bottom: in each folder, subfolders by
 * name and then notes in the order given (most recent first). A note whose folder
 * cannot be reached is shown in the root: a note must never disappear.
 */
export function treeRows(
  folders: readonly Folder[],
  notes: readonly Note[],
  expanded: ReadonlySet<string>,
  activeNoteId: string | null = null,
): TreeRow[] {
  const ordered = withDepth(folders)
  const reachable = new Map(ordered.map((o) => [o.folder.id, o]))
  const children = childrenByParent(folders)
  const notesIn = new Map<string | null, Note[]>()
  const counts = new Map<string, number>()
  const withActive = new Set<string>()
  for (const note of notes) {
    const id = folderIdOf(note)
    const at = id !== null && reachable.has(id) ? id : null
    const list = notesIn.get(at)
    if (list) list.push(note)
    else notesIn.set(at, [note])
    if (at !== null) counts.set(at, (counts.get(at) ?? 0) + 1)
    if (at !== null && note.id === activeNoteId) withActive.add(at)
  }
  // Children before parents, so that totals add up in one pass.
  for (let i = ordered.length - 1; i >= 0; i--) {
    const { id, parentId } = ordered[i].folder
    if (parentId === null) continue
    counts.set(parentId, (counts.get(parentId) ?? 0) + (counts.get(id) ?? 0))
    if (withActive.has(id)) withActive.add(parentId)
  }

  const rows: TreeRow[] = []
  // A stack instead of recursion; what comes first is pushed last.
  const stack: ({ folder: Folder } | { notesOf: string | null; depth: number })[] = [{ notesOf: null, depth: 0 }]
  const pushFolders = (parentId: string | null) => {
    for (const folder of [...(children.get(parentId) ?? [])].sort(compareFolders).reverse()) stack.push({ folder })
  }
  pushFolders(null)
  for (let item = stack.pop(); item; item = stack.pop()) {
    if ('notesOf' in item) {
      for (const note of notesIn.get(item.notesOf) ?? []) rows.push({ type: 'note', note, depth: item.depth })
      continue
    }
    const { folder } = item
    const depth = reachable.get(folder.id)!.depth
    const isOpen = expanded.has(folder.id)
    rows.push({
      type: 'folder',
      folder,
      depth,
      expanded: isOpen,
      count: counts.get(folder.id) ?? 0,
      hasChildren: children.has(folder.id) || notesIn.has(folder.id),
      holdsActive: !isOpen && withActive.has(folder.id),
    })
    if (isOpen) {
      stack.push({ notesOf: folder.id, depth: depth + 1 })
      pushFolders(folder.id)
    }
  }
  return rows
}
