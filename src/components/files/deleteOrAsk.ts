import type { useWorkspace } from '@/app/providers/WorkspaceProvider'
import { isFromFile } from '@/features/files/fileNoteRemoval'

type Workspace = ReturnType<typeof useWorkspace>

/**
 * Deleting a note from the list, the tree or the menu: one from a file of this computer is first explained and
 * confirmed (it is easy to think the file goes with it); any other is deleted at once, with Undo, as always.
 */
export function deleteOrAsk(ws: Workspace, id: string) {
  if (isFromFile(ws.notes?.find((n) => n.id === id))) ws.setDialog({ type: 'note-remove', noteId: id })
  else void ws.deleteNote(id)
}
