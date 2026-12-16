import { useEffect, useMemo, useRef, type KeyboardEvent } from 'react'
import { Home } from 'lucide-react'
import { useWorkspace } from '@/app/providers/WorkspaceProvider'
import { NoteListItem, type NoteBadge, type NoteRowActions } from '@/components/notes/NoteListItem'
import { folderIdOf, ROOT_LABEL } from '@/features/folders/folderRules'
import { treeRows } from '@/features/folders/treeRows'
import { useCurrentAccount } from '@/features/sync/useSync'
import { useMediaQuery } from '@/hooks/useMediaQuery'
import { reportStorageError } from '@/lib/reportStorageError'
import { cn } from '@/lib/utils'
import { notesRepository } from '@/services/storage/notesRepository'
import type { DriveAccount } from '@/types/google'
import type { Note } from '@/types/note'
import { toast } from 'sonner'
import { FolderRow, type FolderRowActions } from './FolderRow'
import { useTreeDrag } from './useTreeDrag'

/** Only meaningful states are flagged; with no account, nothing (everything is local). */
function accountBadge(itemAccount: string | null, accountId: string | null) {
  if (accountId === null) return null
  if (itemAccount === null) return 'local-only' as const
  return itemAccount !== accountId ? ('other-account' as const) : null
}
const noteBadge = (note: Note, accountId: string | null): NoteBadge =>
  note.syncStatus === 'conflict' ? 'conflict' : accountBadge(note.accountId, accountId)

async function linkNote(noteId: string, account: DriveAccount) {
  try {
    if (await notesRepository.linkToAccount([noteId], account.accountId)) {
      toast.success(`A anotação será sincronizada com ${account.email}.`)
    }
  } catch (error) {
    reportStorageError('Não foi possível vincular a anotação.', error)
  }
}

/** Up and Down go from row to row; Tab still works as usual. */
function moveFocus(event: KeyboardEvent<HTMLElement>) {
  if (event.defaultPrevented || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return
  const rows = [...event.currentTarget.querySelectorAll<HTMLElement>('[data-row]')]
  const at = rows.indexOf(event.target as HTMLElement)
  if (at === -1) return
  event.preventDefault()
  rows[at + (event.key === 'ArrowDown' ? 1 : -1)]?.focus()
}

export function NoteTree() {
  const ws = useWorkspace()
  const { folders, activeNote } = ws
  const notes = useMemo(() => ws.notes ?? [], [ws.notes])
  const account = useCurrentAccount()
  const accountId = account?.accountId ?? null
  // On touch screens a drag competes with scrolling: there, moving is done by the menu.
  const draggable = !useMediaQuery('(pointer: coarse)')
  const activeId = activeNote?.id ?? null
  const rows = useMemo(
    () => treeRows(folders.list, notes, folders.expanded, activeId),
    [folders.list, notes, folders.expanded, activeId],
  )
  const drag = useTreeDrag(folders, notes)
  const hasFolders = folders.list.length > 0

  // The rows get the same functions forever, which read the latest state when called.
  const latest = useRef({ ws, account })
  useEffect(() => {
    latest.current = { ws, account }
  })
  const noteActions = useMemo<NoteRowActions>(
    () => ({
      open: (id) => latest.current.ws.openNote(id),
      rename: (id) => latest.current.ws.setDialog({ type: 'rename', noteId: id }),
      move: (id) => latest.current.ws.setDialog({ type: 'move', item: { type: 'note', id } }),
      moveToRoot: (id) => void latest.current.ws.folders.move({ type: 'note', id }, null),
      duplicate: (id) => void latest.current.ws.duplicateNote(id),
      remove: (id) => void latest.current.ws.deleteNote(id),
      link: (id) => latest.current.account && void linkNote(id, latest.current.account),
    }),
    [],
  )
  const folderActions = useMemo<FolderRowActions>(
    () => ({
      toggle: (id, expanded) => latest.current.ws.folders.setExpanded([id], expanded),
      createNote: (id) => void latest.current.ws.createNote(id),
      createIn: (id) => latest.current.ws.setDialog({ type: 'folder-create', parentId: id }),
      rename: (id) => latest.current.ws.setDialog({ type: 'folder-rename', folderId: id }),
      move: (id) => latest.current.ws.setDialog({ type: 'move', item: { type: 'folder', id } }),
      remove: (id) => latest.current.ws.setDialog({ type: 'folder-delete', folderId: id }),
      link: (id) => latest.current.account && void latest.current.ws.folders.link(id, latest.current.account),
    }),
    [],
  )

  const over = drag.target
  const overRoot = over?.folderId === null
  const linkLabel = account ? `Sincronizar com ${account.email}` : undefined

  return (
    <div className="flex min-h-0 flex-1 flex-col" onKeyDown={moveFocus} {...drag.handlers}>
      {/* The empty space below the last row also stands for the root. */}
      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2" data-drop-folder="">
        {/* Not a button: only a place to drop things, always in sight. */}
        {hasFolders && (
          <div
            data-root
            className={cn(
              'mb-px flex h-8 cursor-default items-center gap-2 rounded-md px-2.5 text-sm text-muted-foreground select-none pointer-coarse:h-10',
              overRoot && (over.error ? 'ring-2 ring-destructive/50 ring-inset' : 'bg-primary/10 ring-2 ring-primary ring-inset'),
            )}
          >
            <Home aria-hidden className="size-4" />
            {ROOT_LABEL}
          </div>
        )}
        {ws.notes && notes.length === 0 && !hasFolders ? (
          <p className="px-3 py-6 text-center text-sm text-muted-foreground">
            Nenhuma anotação ainda.
            <br />
            Comece a escrever ao lado.
          </p>
        ) : (
          <ul className="flex flex-col gap-px">
            {rows.map((row) =>
              row.type === 'folder' ? (
                <FolderRow
                  key={row.folder.id}
                  id={row.folder.id}
                  name={row.folder.name}
                  depth={row.depth}
                  expanded={row.expanded}
                  hasChildren={row.hasChildren}
                  count={row.count}
                  holdsActive={row.holdsActive}
                  badge={accountBadge(row.folder.accountId, accountId)}
                  linkLabel={row.folder.accountId === null ? linkLabel : undefined}
                  draggable={draggable}
                  drop={over?.folderId === row.folder.id ? (over.error ? 'invalid' : 'valid') : null}
                  actions={folderActions}
                />
              ) : (
                <NoteListItem
                  key={row.note.id}
                  id={row.note.id}
                  title={row.note.title}
                  folderId={folderIdOf(row.note)}
                  depth={row.depth}
                  hasFolders={hasFolders}
                  active={row.note.id === activeId}
                  badge={noteBadge(row.note, accountId)}
                  linkLabel={row.note.accountId === null ? linkLabel : undefined}
                  draggable={draggable && hasFolders}
                  actions={noteActions}
                />
              ),
            )}
          </ul>
        )}
      </div>
      {drag.item && (
        <p role="status" className={cn('shrink-0 truncate border-t px-3 py-2 text-xs', over?.error ? 'text-destructive' : 'text-muted-foreground')}>
          {!over ? 'Solte em uma pasta ou na raiz' : (over.error ?? `Mover para ${over.label}`)}
        </p>
      )}
    </div>
  )
}
