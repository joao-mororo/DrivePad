import { useEffect, useMemo, useRef, type KeyboardEvent } from 'react'
import { useWorkspace } from '@/app/providers/WorkspaceProvider'
import { deleteOrAsk } from '@/components/files/deleteOrAsk'
import { NoteListItem, type NoteBadge, type NoteRowActions } from '@/components/notes/NoteListItem'
import { isFromFile } from '@/features/files/fileNoteRemoval'
import { folderIdOf, folderPath } from '@/features/folders/folderRules'
import { treeRows } from '@/features/folders/treeRows'
import { useSettings } from '@/features/settings/useSettings'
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
  const { showTreeIcons, showTreeArrows } = useSettings().settings.preferences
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
      openInNewTab: (id) => latest.current.ws.openNoteInNewTab(id),
      duplicate: (id) => void latest.current.ws.duplicateNote(id),
      remove: (id) => deleteOrAsk(latest.current.ws, id),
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
      downloadZip: (id) => latest.current.ws.setDialog({ type: 'zip-download', folderId: id }),
    }),
    [],
  )

  const over = drag.target
  const overRoot = over?.folderId === null
  const linkLabel = account ? `Sincronizar com ${account.email}` : undefined

  return (
    <div className="flex min-h-0 flex-1 flex-col" onKeyDown={moveFocus} {...drag.handlers}>
      <div
        data-scroll-list
        className={cn(
          'flex min-h-0 flex-1 flex-col overflow-y-auto px-1.5',
          overRoot && !over.error && 'bg-primary/5 ring-2 ring-primary ring-inset',
        )}
      >
        {ws.notes && notes.length === 0 && !hasFolders ? (
          <p className="px-3 py-6 text-center text-sm text-muted-foreground">
            Nenhuma anotação ainda.
            <br />
            Comece a escrever ao lado.
          </p>
        ) : (
          <ul className="flex shrink-0 flex-col gap-px">
            {rows.map((row) =>
              row.type === 'folder' ? (
                <FolderRow
                  key={row.folder.id}
                  id={row.folder.id}
                  name={row.folder.name}
                  path={folderPath(folders.map, row.folder.id)}
                  depth={row.depth}
                  expanded={row.expanded}
                  hasChildren={row.hasChildren}
                  count={row.count}
                  holdsActive={row.holdsActive}
                  badge={accountBadge(row.folder.accountId, accountId)}
                  linkLabel={row.folder.accountId === null ? linkLabel : undefined}
                  showIcons={showTreeIcons}
                  showArrows={showTreeArrows}
                  draggable={draggable}
                  drop={over?.folderId === row.folder.id ? (over.error ? 'invalid' : 'valid') : null}
                  actions={folderActions}
                />
              ) : (
                <NoteListItem
                  key={row.note.id}
                  id={row.note.id}
                  name={ws.nameOf(row.note)}
                  path={row.depth === 0 ? ws.nameOf(row.note) : `${folderPath(folders.map, folderIdOf(row.note))} / ${ws.nameOf(row.note)}`}
                  folderId={folderIdOf(row.note)}
                  depth={row.depth}
                  hasFolders={hasFolders}
                  active={row.note.id === activeId}
                  badge={noteBadge(row.note, accountId)}
                  linkLabel={row.note.accountId === null ? linkLabel : undefined}
                  fromFile={isFromFile(row.note)}
                  showIcons={showTreeIcons}
                  showArrows={showTreeArrows}
                  draggable={draggable && hasFolders}
                  actions={noteActions}
                />
              ),
            )}
          </ul>
        )}
        {/* The root: this empty space, and the notes directly in it. Not the gaps between rows, where a slip would move things. */}
        <div data-drop-folder="" className="min-h-2 flex-1" />
      </div>
      {/* Also the root, and always in sight: a long list may have no empty space left. */}
      {drag.item && (
        <p
          role="status"
          data-drop-folder=""
          data-drop-strip
          className={cn('shrink-0 truncate border-t px-3 py-3 text-xs', over?.error && !overRoot ? 'text-destructive' : 'text-muted-foreground')}
        >
          {over ? (over.error ?? `Mover para ${over.label}`) : drag.rootAllowed ? 'Solte em uma pasta, ou aqui para a raiz' : 'Solte em uma pasta'}
        </p>
      )}
    </div>
  )
}
