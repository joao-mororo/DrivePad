import { useState } from 'react'
import { useWorkspace } from '@/app/providers/WorkspaceProvider'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { isFromFile, REMOVE_FROM_DRIVEPAD, removalPoints } from '@/features/files/fileNoteRemoval'
import type { Note } from '@/types/note'

/** Title, explanation and buttons: shared by this dialog and the command palette's step. */
export function RemoveFileNoteContent({ note, onCancel, onConfirm }: { note: Note; onCancel(): void; onConfirm(): void }) {
  const { nameOf } = useWorkspace()
  return (
    <>
      <DialogHeader>
        <DialogTitle className="leading-tight break-words">
          {REMOVE_FROM_DRIVEPAD} “{nameOf(note)}”?
        </DialogTitle>
        <DialogDescription asChild>
          <div className="grid gap-2">
            <ul className="grid list-disc gap-1 pl-5">
              {removalPoints(note).map((point) => (
                <li key={point}>{point}</li>
              ))}
            </ul>
            <p>Logo depois de remover, ainda dá para desfazer pelo aviso que aparece.</p>
          </div>
        </DialogDescription>
      </DialogHeader>
      <DialogFooter>
        {/* The focus starts here: pressing Enter once more removes nothing. */}
        <Button type="button" variant="outline" autoFocus onClick={onCancel}>
          Cancelar
        </Button>
        <Button type="button" variant="destructive" onClick={onConfirm}>
          {REMOVE_FROM_DRIVEPAD}
        </Button>
      </DialogFooter>
    </>
  )
}

/** The confirmation `deleteOrAsk` opens. */
export function RemoveFileNoteDialog() {
  const ws = useWorkspace()
  const current = ws.dialog?.type === 'note-remove' ? ws.dialog : null
  // Keep showing the last one while it animates closed (state adjusted during render).
  const [shown, setShown] = useState(current)
  if (current && current !== shown) setShown(current)
  // Removed or no longer tied to its file meanwhile (another tab, a sync): nothing left to confirm here.
  const note = shown ? ws.notes?.find((n) => n.id === shown.noteId) : undefined
  const close = () => ws.setDialog(null)

  return (
    <Dialog open={current !== null && isFromFile(note)} onOpenChange={(open) => !open && close()}>
      <DialogContent className="sm:max-w-md">
        {note && (
          <RemoveFileNoteContent
            note={note}
            onCancel={close}
            onConfirm={() => {
              close()
              void ws.deleteNote(note.id)
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}
