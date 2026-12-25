import { useCallback, useState } from 'react'
import { useWorkspace } from '@/app/providers/WorkspaceProvider'
import { PaletteHints, PaletteList } from '@/components/command-palette/PaletteList'
import { RemoveFileNoteContent } from '@/components/files/RemoveFileNoteDialog'
import { Button } from '@/components/ui/button'
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { NOTE_COMMANDS, OPEN_NOTE, type NoteAction } from '@/features/command-palette/commands'
import { destinationSections, EMPTY_LIST, noteActionSections } from '@/features/command-palette/paletteSections'
import { isFromFile, REMOVE_FROM_DRIVEPAD } from '@/features/files/fileNoteRemoval'
import { folderIdOf, folderPath } from '@/features/folders/folderRules'
import { moveDestinations } from '@/features/folders/moveDestinations'
import type { Note } from '@/types/note'

/** The steps of the palette that are about one note. */

const ACTIONS = [OPEN_NOTE, ...NOTE_COMMANDS]
const buildActions = (query: string) => noteActionSections(query, ACTIONS)
// The same deletion, called what it is for a note from a file of this computer (the file stays).
const FILE_ACTIONS = ACTIONS.map((command) =>
  command.noteAction === 'delete' ? { ...command, name: `${REMOVE_FROM_DRIVEPAD}…`, keywords: [...command.keywords, 'excluir'] } : command,
)
const buildFileActions = (query: string) => noteActionSections(query, FILE_ACTIONS)

function NoteHeading({ note }: { note: Note }) {
  const { nameOf, folders } = useWorkspace()
  const folderId = folderIdOf(note)
  return (
    <p className="flex min-w-0 items-baseline gap-2 px-4 pt-2.5">
      <span className="min-w-0 truncate text-sm font-medium">{nameOf(note)}</span>
      {folderId !== null && <span className="min-w-0 shrink-[2] truncate text-xs text-muted-foreground">{folderPath(folders.map, folderId)}</span>}
    </p>
  )
}

export function NoteActionsStep({ note, onBack, onAction }: { note: Note; onBack(): void; onAction(action: NoteAction): void }) {
  const [state, setState] = useState(EMPTY_LIST)
  return (
    <PaletteList
      state={state}
      onStateChange={setState}
      build={isFromFile(note) ? buildFileActions : buildActions}
      label="Ações da anotação"
      placeholder="O que fazer com esta anotação?"
      autoFocus
      onBack={onBack}
      heading={<NoteHeading note={note} />}
      footer={() => (
        <PaletteHints>
          <span>↑↓ navegar</span>
          <span>Enter escolher</span>
          <span>Esc voltar</span>
        </PaletteHints>
      )}
      onChoose={(item) => item.type === 'command' && 'noteAction' in item.command && onAction(item.command.noteAction)}
    />
  )
}

export function MoveNoteStep({ note, onBack, onMove }: { note: Note; onBack(): void; onMove(folderId: string | null): void }) {
  const { folders } = useWorkspace()
  const { list, map } = folders
  const [state, setState] = useState(EMPTY_LIST)
  const build = useCallback((query: string) => destinationSections(query, moveDestinations(note, list, map), map), [note, list, map])
  return (
    <PaletteList
      state={state}
      onStateChange={setState}
      build={build}
      label="Pasta de destino"
      placeholder="Mover para qual pasta?"
      autoFocus
      onBack={onBack}
      heading={<NoteHeading note={note} />}
      footer={(selected) => (
        <p role="status" className="truncate border-t px-3.5 py-2 text-xs text-muted-foreground">
          {selected?.type === 'destination' ? (
            <>
              Mover para: <span className="text-foreground">{folderPath(map, selected.destination.id)}</span>
            </>
          ) : (
            'Nenhum destino disponível.'
          )}
        </p>
      )}
      onChoose={(item) => item.type === 'destination' && onMove(item.destination.id)}
    />
  )
}

export function DeleteNoteStep({ note, onCancel, onConfirm }: { note: Note; onCancel(): void; onConfirm(): void }) {
  const { nameOf } = useWorkspace()
  if (isFromFile(note))
    return (
      <div className="grid gap-4 p-4">
        <RemoveFileNoteContent note={note} onCancel={onCancel} onConfirm={onConfirm} />
      </div>
    )
  return (
    <div className="grid gap-4 p-4">
      <DialogHeader>
        <DialogTitle className="leading-tight break-words">Excluir a anotação “{nameOf(note)}”?</DialogTitle>
        <DialogDescription>Logo depois de excluir, ainda dá para desfazer pelo aviso que aparece.</DialogDescription>
      </DialogHeader>
      <DialogFooter>
        {/* The focus starts here: pressing Enter once more deletes nothing. */}
        <Button type="button" variant="outline" autoFocus onClick={onCancel}>
          Cancelar
        </Button>
        <Button type="button" variant="destructive" onClick={onConfirm}>
          Excluir
        </Button>
      </DialogFooter>
    </div>
  )
}
