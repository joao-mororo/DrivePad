import { useState } from 'react'
import { ChevronRight } from 'lucide-react'
import { useLiveQuery } from 'dexie-react-hooks'
import { toast } from 'sonner'
import { useWorkspace } from '@/app/providers/WorkspaceProvider'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { db } from '@/database/db'
import { displayTitle } from '@/features/notes/displayName'
import { conflictResolver } from '@/services/sync'
import { ConflictResolutionError, type ConflictChoice } from '@/services/sync/conflictResolution'
import type { Note } from '@/types/note'
import { formatFull } from '@/utils/date'

const SAVED_NOTE = 'A versão descartada fica em Arquivo → Versões guardadas.'

/** Notes waiting for a conflict decision, any account, deleted ones included. */
function useConflictNotes(): Note[] | undefined {
  return useLiveQuery(async () => {
    const notes = await db.notes.where('syncStatus').equals('conflict').toArray()
    return notes.sort((a, b) => b.updatedAt - a.updatedAt)
  })
}

export function ConflictDialog() {
  const { dialog, setDialog, editorRef, openNote } = useWorkspace()
  const conflicts = useConflictNotes()
  const open = dialog?.type === 'conflict'
  const requestedId = dialog?.type === 'conflict' ? dialog.noteId : undefined
  const note = requestedId ? conflicts?.find((n) => n.id === requestedId) : conflicts?.length === 1 ? conflicts[0] : undefined

  const close = () => setDialog(null)

  const resolve = async (target: Note, choice: ConflictChoice, done: string) => {
    try {
      await editorRef.current?.flush() // pending typing is part of "this device's" version
      const copyId = await conflictResolver.resolve(target.id, choice)
      toast.success(done)
      if (copyId) openNote(copyId)
      else if (choice.type === 'keep-remote' && target.conflict?.kind === 'modified-after-delete') openNote(target.id)
      if ((conflicts?.length ?? 0) > 1) setDialog({ type: 'conflict' })
      else close()
    } catch (error) {
      console.error('Conflict resolution failed', error)
      toast.error(error instanceof ConflictResolutionError ? error.message : 'Não foi possível aplicar a escolha.')
    }
  }

  return (
    <Dialog open={open && !!conflicts} onOpenChange={(o) => !o && close()}>
      <DialogContent className="sm:max-w-3xl">
        {note?.conflict ? (
          <ConflictView key={note.id} note={note} onResolve={resolve} onCancel={close} />
        ) : (
          <ConflictList conflicts={conflicts ?? []} onPick={(id) => setDialog({ type: 'conflict', noteId: id })} onClose={close} />
        )}
      </DialogContent>
    </Dialog>
  )
}

function ConflictList({ conflicts, onPick, onClose }: { conflicts: Note[]; onPick(id: string): void; onClose(): void }) {
  const { nameOf } = useWorkspace()
  return (
    <>
      <DialogHeader>
        <DialogTitle>Conflitos de sincronização</DialogTitle>
        <DialogDescription>
          {conflicts.length === 0
            ? 'Nenhum conflito pendente.'
            : 'Estas anotações mudaram aqui e em outro lugar. Nada foi sobrescrito: escolha o que manter em cada uma.'}
        </DialogDescription>
      </DialogHeader>
      {conflicts.length > 0 && (
        <ul className="grid gap-1">
          {conflicts.map((n) => (
            <li key={n.id}>
              <button
                type="button"
                onClick={() => onPick(n.id)}
                className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-sm hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                <span className="min-w-0 flex-1 truncate">{nameOf(n)}</span>
                <span className="shrink-0 text-xs text-muted-foreground">{kindLabel(n)}</span>
                <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <DialogFooter>
        <Button variant="outline" onClick={onClose}>
          Fechar
        </Button>
      </DialogFooter>
    </>
  )
}

function kindLabel(note: Note): string {
  switch (note.conflict?.kind) {
    case 'modified':
      return 'Alterada nos dois lugares'
    case 'deleted-remotely':
      return 'Excluída no Drive'
    case 'modified-after-delete':
      return 'Excluída aqui, alterada no Drive'
    default:
      return ''
  }
}

function TextPane({ label, text, detail }: { label: string; text: string; detail?: string }) {
  return (
    <div className="grid min-w-0 gap-1">
      <p className="text-xs font-medium text-muted-foreground">
        {label}
        {detail && <span className="font-normal"> · {detail}</span>}
      </p>
      <textarea
        readOnly
        value={text}
        aria-label={label}
        className="h-48 resize-none rounded-md border bg-editor p-2 font-mono text-xs leading-relaxed outline-none focus-visible:ring-2 focus-visible:ring-ring sm:h-64"
      />
    </div>
  )
}

function ConflictView({
  note,
  onResolve,
  onCancel,
}: {
  note: Note
  onResolve(note: Note, choice: ConflictChoice, done: string): Promise<void>
  onCancel(): void
}) {
  const name = useWorkspace().nameOf(note)
  const conflict = note.conflict!
  const remoteName = conflict.remoteTitle && displayTitle(conflict.remoteTitle)
  const [merging, setMerging] = useState(false)
  const [merged, setMerged] = useState(note.content)
  const [busy, setBusy] = useState(false)
  const remoteWhen = conflict.remoteModifiedTime ? formatFull(Date.parse(conflict.remoteModifiedTime)) : undefined

  const act = async (choice: ConflictChoice, done: string) => {
    setBusy(true)
    try {
      await onResolve(note, choice, done)
    } finally {
      setBusy(false)
    }
  }

  if (conflict.kind === 'modified') {
    return (
      <>
        <DialogHeader>
          <DialogTitle>Conflito em “{name}”</DialogTitle>
          <DialogDescription>
            Esta anotação foi alterada neste dispositivo e em outro lugar desde a última sincronização. Nada foi
            sobrescrito. {SAVED_NOTE}
          </DialogDescription>
        </DialogHeader>
        {merging ? (
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="grid min-w-0 gap-1">
              <label htmlFor="conflict-merge" className="text-xs font-medium text-muted-foreground">
                Texto combinado (editável)
              </label>
              <textarea
                id="conflict-merge"
                autoFocus
                value={merged}
                onChange={(e) => setMerged(e.target.value)}
                className="h-48 resize-none rounded-md border bg-editor p-2 font-mono text-xs leading-relaxed outline-none focus-visible:ring-2 focus-visible:ring-ring sm:h-64"
              />
            </div>
            <TextPane label="Versão do Google Drive" text={conflict.remoteContent ?? ''} detail={remoteWhen} />
          </div>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2">
            <TextPane label="Neste dispositivo" text={note.content} detail={formatFull(note.updatedAt)} />
            <TextPane
              label="No Google Drive"
              text={conflict.remoteContent ?? ''}
              detail={[remoteName && remoteName !== displayTitle(note.title) ? `“${remoteName}”` : null, remoteWhen]
                .filter(Boolean)
                .join(' · ')}
            />
          </div>
        )}
        <DialogFooter className="flex-wrap gap-2">
          {merging ? (
            <>
              <Button variant="outline" disabled={busy} onClick={() => setMerging(false)}>
                Voltar
              </Button>
              <Button disabled={busy} onClick={() => void act({ type: 'merge', content: merged }, 'Texto combinado salvo.')}>
                Salvar texto combinado
              </Button>
            </>
          ) : (
            <>
              <Button variant="ghost" disabled={busy} onClick={onCancel}>
                Decidir depois
              </Button>
              <Button variant="outline" disabled={busy} onClick={() => setMerging(true)}>
                Combinar…
              </Button>
              <Button variant="outline" disabled={busy} onClick={() => void act({ type: 'keep-both' }, 'As duas versões foram mantidas.')}>
                Manter as duas
              </Button>
              <Button variant="outline" disabled={busy} onClick={() => void act({ type: 'keep-remote' }, 'Versão do Drive mantida.')}>
                Manter a do Drive
              </Button>
              <Button disabled={busy} onClick={() => void act({ type: 'keep-local' }, 'Versão deste dispositivo mantida.')}>
                Manter a deste dispositivo
              </Button>
            </>
          )}
        </DialogFooter>
      </>
    )
  }

  if (conflict.kind === 'deleted-remotely') {
    return (
      <>
        <DialogHeader>
          <DialogTitle>“{name}” foi excluída no Google Drive</DialogTitle>
          <DialogDescription>
            O arquivo foi excluído ou removido da pasta DrivePad em outro lugar, mas esta anotação tem alterações feitas
            neste dispositivo. Nada foi apagado aqui.
          </DialogDescription>
        </DialogHeader>
        <TextPane label="Neste dispositivo" text={note.content} detail={formatFull(note.updatedAt)} />
        <DialogFooter className="gap-2">
          <Button variant="ghost" disabled={busy} onClick={onCancel}>
            Decidir depois
          </Button>
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => void act({ type: 'keep-remote' }, 'Exclusão confirmada. O texto ficou em Versões guardadas.')}
          >
            Confirmar exclusão
          </Button>
          <Button disabled={busy} onClick={() => void act({ type: 'keep-local' }, 'A anotação será restaurada no Google Drive.')}>
            Restaurar no Drive
          </Button>
        </DialogFooter>
      </>
    )
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>“{name}” mudou depois de ser excluída</DialogTitle>
        <DialogDescription>
          Você excluiu esta anotação neste dispositivo, mas ela foi alterada em outro lugar. O arquivo continua no Google
          Drive até você decidir.
        </DialogDescription>
      </DialogHeader>
      <TextPane label="Versão atual no Google Drive" text={conflict.remoteContent ?? ''} detail={remoteWhen} />
      <DialogFooter className="gap-2">
        <Button variant="ghost" disabled={busy} onClick={onCancel}>
          Decidir depois
        </Button>
        <Button
          variant="outline"
          disabled={busy}
          onClick={() => void act({ type: 'keep-local' }, 'Exclusão confirmada. O texto do Drive ficou em Versões guardadas.')}
        >
          Confirmar exclusão
        </Button>
        <Button disabled={busy} onClick={() => void act({ type: 'keep-remote' }, 'Anotação restaurada com a versão do Drive.')}>
          Restaurar a versão do Drive
        </Button>
      </DialogFooter>
    </>
  )
}
