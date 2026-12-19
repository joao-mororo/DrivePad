import { useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { toast } from 'sonner'
import { useWorkspace } from '@/app/providers/WorkspaceProvider'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { displayTitle } from '@/features/notes/displayName'
import { cn } from '@/lib/utils'
import { conflictResolver } from '@/services/sync'
import type { NoteRevision } from '@/types/note'
import { formatFull } from '@/utils/date'

const REASONS: Record<NoteRevision['reason'], string> = {
  'conflict-detected': 'Conflito detectado',
  'conflict-resolved': 'Descartada ao resolver um conflito',
  'deleted-remotely': 'Excluída em outro lugar',
  'replaced-while-editing': 'Substituída enquanto você digitava',
  overwritten: 'Substituída por outra alteração',
}

const SOURCES: Record<NoteRevision['source'], string> = {
  local: 'deste dispositivo',
  remote: 'de outro lugar',
}

/**
 * Recovery copies kept by sync (conflicts, remote deletions). Restoring one
 * always creates a new note; existing notes are never overwritten from here.
 */
export function RevisionsDialog() {
  const { dialog, setDialog, openNote } = useWorkspace()
  const open = dialog?.type === 'revisions'
  const revisions = useLiveQuery(() => (open ? conflictResolver.listRevisions() : Promise.resolve([])), [open])
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const selected = revisions?.find((r) => r.id === selectedId) ?? revisions?.[0]
  const [busy, setBusy] = useState(false)

  const restore = async (revision: NoteRevision) => {
    setBusy(true)
    try {
      const note = await conflictResolver.restoreRevision(revision.id!)
      toast.success(`Versão restaurada como “${displayTitle(note.title)}”.`)
      setDialog(null)
      openNote(note.id)
    } catch (error) {
      console.error('Restore failed', error)
      toast.error('Não foi possível restaurar esta versão.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && setDialog(null)}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>Versões guardadas</DialogTitle>
          <DialogDescription>
            Cópias mantidas pela sincronização quando duas versões se encontraram ou uma anotação foi excluída em outro
            lugar. Restaurar cria uma nova anotação.
          </DialogDescription>
        </DialogHeader>

        {revisions && revisions.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">Nenhuma versão guardada.</p>
        ) : (
          <div className="grid min-h-0 gap-3 sm:grid-cols-[16rem_1fr]">
            <ul className="grid max-h-72 content-start gap-px overflow-y-auto" aria-label="Versões">
              {revisions?.map((r) => (
                <li key={r.id}>
                  <button
                    type="button"
                    aria-current={r.id === selected?.id ? 'true' : undefined}
                    onClick={() => setSelectedId(r.id!)}
                    className={cn(
                      'grid w-full gap-0.5 rounded-md px-2.5 py-1.5 text-left hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                      r.id === selected?.id && 'bg-accent',
                    )}
                  >
                    <span className="truncate text-sm">{displayTitle(r.title)}</span>
                    <span className="truncate text-xs text-muted-foreground">
                      {formatFull(r.createdAt)} · {SOURCES[r.source]}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            {selected && (
              <div className="grid min-w-0 content-start gap-1">
                <p className="text-xs text-muted-foreground">{REASONS[selected.reason]}</p>
                <textarea
                  readOnly
                  value={selected.content}
                  aria-label={`Conteúdo de ${displayTitle(selected.title)}`}
                  className="h-64 resize-none rounded-md border bg-editor p-2 font-mono text-xs leading-relaxed outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
              </div>
            )}
          </div>
        )}

        <DialogFooter className="gap-2">
          <Button variant="outline" onClick={() => setDialog(null)}>
            Fechar
          </Button>
          {selected && (
            <Button disabled={busy} onClick={() => void restore(selected)}>
              Restaurar como nova anotação
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
