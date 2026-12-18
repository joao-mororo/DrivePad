import { useState, type FormEvent } from 'react'
import { useWorkspace } from '@/app/providers/WorkspaceProvider'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { displayTitle } from '@/features/notes/displayName'
import { TITLE_MAX_LENGTH } from '@/features/notes/noteRules'

export function RenameNoteDialog() {
  const { dialog, setDialog, notes, renameNote, editorRef } = useWorkspace()
  const noteId = dialog?.type === 'rename' ? dialog.noteId : null
  // Keep showing the last note while the dialog animates closed (state adjusted during render).
  const [shownId, setShownId] = useState(noteId)
  if (noteId !== null && noteId !== shownId) setShownId(noteId)
  const note = notes?.find((n) => n.id === shownId)
  const open = noteId !== null && !!note

  const close = () => {
    setDialog(null)
    requestAnimationFrame(() => editorRef.current?.surface?.focus())
  }

  return (
    <Dialog open={open} onOpenChange={(open) => !open && close()}>
      <DialogContent className="sm:max-w-sm">
        {/* Keyed so the form resets each time a different note is renamed. */}
        {note && <RenameForm key={note.id} noteId={note.id} name={displayTitle(note.title)} onDone={close} rename={renameNote} />}
      </DialogContent>
    </Dialog>
  )
}

/** Also used by the command palette. */
export function RenameForm({
  noteId,
  name,
  onDone,
  rename,
}: {
  noteId: string
  /** As shown: the stored title may have more. */
  name: string
  /** `title`: the new name; null if nothing was changed (or the user gave up). */
  onDone(title: string | null): void
  rename: (id: string, title: string) => Promise<{ ok: true; title: string } | { ok: false; error: string }>
}) {
  const [value, setValue] = useState(name)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    // Nothing typed: the stored title must not change just because less of it is shown.
    if (value === name) return onDone(null)
    setBusy(true)
    const result = await rename(noteId, value)
    setBusy(false)
    if (result.ok) onDone(result.title)
    else setError(result.error)
  }

  return (
    <form onSubmit={(e) => void submit(e)} className="grid gap-4">
      <DialogHeader>
        <DialogTitle>Renomear anotação</DialogTitle>
        <DialogDescription>O nome também é usado no arquivo do Google Drive.</DialogDescription>
      </DialogHeader>
      <div className="grid gap-1.5">
        <Input
          autoFocus
          value={value}
          maxLength={TITLE_MAX_LENGTH}
          aria-label="Nome da anotação"
          aria-invalid={!!error || undefined}
          aria-describedby={error ? 'rename-error' : undefined}
          onFocus={(e) => e.currentTarget.select()}
          onChange={(e) => {
            setValue(e.target.value)
            setError(null)
          }}
        />
        {error && (
          <p id="rename-error" role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={() => onDone(null)}>
          Cancelar
        </Button>
        <Button type="submit" disabled={busy}>
          Renomear
        </Button>
      </DialogFooter>
    </form>
  )
}
