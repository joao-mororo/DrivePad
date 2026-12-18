import type { Folder } from '@/types/folder'
import type { Note } from '@/types/note'
import { folderMoveError, noteMoveError, ROOT_LABEL } from './folderRules'
import { treeRows } from './treeRows'

export interface MoveDestination {
  /** Null = root. */
  id: string | null
  name: string
  depth: number
  /** Why it cannot go there, or null if it can. */
  error: string | null
}

/** Every place there is, as a hierarchy, starting with the root. */
export function moveDestinations(source: Note | Folder, list: readonly Folder[], map: ReadonlyMap<string, Folder>): MoveDestination[] {
  const errorFor = (id: string | null) => ('title' in source ? noteMoveError(source, id, map) : folderMoveError(source, id, map))
  return [
    { id: null, name: ROOT_LABEL, depth: 0, error: errorFor(null) },
    ...treeRows(list, [], new Set(map.keys())).flatMap((row) =>
      row.type === 'folder' ? [{ id: row.folder.id, name: row.folder.name, depth: row.depth + 1, error: errorFor(row.folder.id) }] : [],
    ),
  ]
}
