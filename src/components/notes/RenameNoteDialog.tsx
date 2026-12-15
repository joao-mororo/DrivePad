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
import { extensionOf, TITLE_MAX_LENGTH } from '@/features/notes/noteRules'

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
        {note && <RenameForm key={note.id} noteId={note.id} title={note.title} extension={extensionOf(note)} onDone={close} rename={renameNote} />}
      </DialogContent>
    </Dialog>
  )
}

function RenameForm({
  noteId,
  title,
  extension,
  onDone,
  rename,
}: {
  noteId: string
  title: string
  /** May be empty: files that never had an extension keep it that way. */
  extension: string
  onDone(): void
  rename: (id: string, title: string) => Promise<{ ok: true; title: string } | { ok: false; error: string }>
}) {
  const [value, setValue] = useState(title)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    const result = await rename(noteId, value)
    setBusy(false)
    if (result.ok) onDone()
    else setError(result.error)
  }

  return (
    <form onSubmit={(e) => void submit(e)} className="grid gap-4">
      <DialogHeader>
        <DialogTitle>Renomear anotação</DialogTitle>
        <DialogDescription>O nome também é usado no arquivo{extension && ` ${extension}`} do Google Drive.</DialogDescription>
      </DialogHeader>
      <div className="grid gap-1.5">
        <div className="flex items-center gap-1">
          <Input
            autoFocus
            value={value}
            maxLength={TITLE_MAX_LENGTH + extension.length}
            aria-label="Nome da anotação"
            aria-invalid={!!error || undefined}
            aria-describedby={error ? 'rename-error' : undefined}
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => {
              setValue(e.target.value)
              setError(null)
            }}
          />
          <span className="text-sm text-muted-foreground">{extension}</span>
        </div>
        {error && (
          <p id="rename-error" role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onDone}>
          Cancelar
        </Button>
        <Button type="submit" disabled={busy}>
          Renomear
        </Button>
      </DialogFooter>
    </form>
  )
}
