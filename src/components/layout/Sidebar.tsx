import { FilePlus2, PanelLeftClose } from 'lucide-react'
import { useWorkspace } from '@/app/providers/WorkspaceProvider'
import { toast } from 'sonner'
import { NoteListItem, type NoteBadge } from '@/components/notes/NoteListItem'
import { useCurrentAccount } from '@/features/sync/useSync'
import { notesRepository } from '@/services/storage/notesRepository'
import type { DriveAccount } from '@/types/google'
import type { Note } from '@/types/note'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { shortcut } from '@/utils/platform'

/** Only meaningful states are flagged; with no account, nothing (everything is local). */
function badgeFor(note: Note, accountId: string | null): NoteBadge {
  if (note.syncStatus === 'conflict') return 'conflict'
  if (accountId === null) return null
  if (note.accountId === null) return 'local-only'
  return note.accountId !== accountId ? 'other-account' : null
}

async function link(noteId: string, account: DriveAccount) {
  try {
    if (await notesRepository.linkToAccount([noteId], account.accountId)) {
      toast.success(`A anotação será sincronizada com ${account.email}.`)
    }
  } catch (error) {
    console.error('Linking failed', error)
    toast.error('Não foi possível vincular a anotação.')
  }
}

export function Sidebar() {
  const { notes, activeNote, openNote, createNote, deleteNote, duplicateNote, setDialog, sidebarOpen, setSidebarOpen, isMobile } =
    useWorkspace()

  const account = useCurrentAccount()

  if (!sidebarOpen) return null

  return (
    <>
      {isMobile && (
        <div
          aria-hidden
          className="fixed inset-0 z-30 bg-black/30 animate-in fade-in-0"
          onClick={() => setSidebarOpen(false)}
        />
      )}
      <nav
        aria-label="Anotações"
        className={cn(
          'flex w-64 shrink-0 flex-col border-r bg-chrome',
          isMobile && 'fixed inset-y-0 left-0 z-40 w-[min(18rem,85vw)] pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] shadow-xl animate-in slide-in-from-left duration-150',
        )}
        onKeyDown={(e) => {
          if (isMobile && e.key === 'Escape') setSidebarOpen(false)
        }}
      >
        <div className="flex h-9 shrink-0 items-center gap-1 pr-1.5 pl-3">
          <h2 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">Anotações</h2>
          <span className="text-xs text-muted-foreground tabular-nums">{notes?.length ? `(${notes.length})` : ''}</span>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="icon-sm" className="ml-auto" aria-label="Nova anotação" onClick={() => void createNote()}>
                <FilePlus2 />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Nova anotação ({shortcut('Mod', 'N')})</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="icon-sm" aria-label="Recolher painel" onClick={() => setSidebarOpen(false)}>
                <PanelLeftClose />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Recolher painel</TooltipContent>
          </Tooltip>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2">
          {notes && notes.length === 0 ? (
            <p className="px-3 py-6 text-center text-sm text-muted-foreground">
              Nenhuma anotação ainda.
              <br />
              Comece a escrever ao lado.
            </p>
          ) : (
            <ul className="flex flex-col gap-px">
              {notes?.map((note) => (
                <NoteListItem
                  key={note.id}
                  note={note}
                  active={note.id === activeNote?.id}
                  badge={badgeFor(note, account?.accountId ?? null)}
                  link={
                    account && note.accountId === null
                      ? { label: `Sincronizar com ${account.email}`, onSelect: () => void link(note.id, account) }
                      : undefined
                  }
                  onOpen={() => openNote(note.id)}
                  onRename={() => setDialog({ type: 'rename', noteId: note.id })}
                  onDuplicate={() => void duplicateNote(note.id)}
                  onDelete={() => void deleteNote(note.id)}
                />
              ))}
            </ul>
          )}
        </div>
      </nav>
    </>
  )
}
