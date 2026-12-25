import { memo, useState } from 'react'
import { CloudUpload, Copy, FileText, FolderInput, HardDrive, Home, MoreHorizontal, Pencil, SquareArrowOutUpRight, Trash2, TriangleAlert, UserRound } from 'lucide-react'
import { ACTIONS_CLASS, indent, LINE_CLASS, NOTE_BASE_WITH_ARROWS, onRowKeyDown, ROW_BASE, ROW_CLASS } from '@/components/folders/rowStyles'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { REMOVE_FROM_DRIVEPAD } from '@/features/files/fileNoteRemoval'
import { cn } from '@/lib/utils'

/** Sync situation worth showing next to the title. */
export type NoteBadge = 'conflict' | 'local-only' | 'other-account' | null

const BADGES = {
  conflict: { icon: TriangleAlert, label: 'Conflito de sincronização', className: 'text-amber-600 dark:text-amber-400' },
  'local-only': { icon: HardDrive, label: 'Só neste dispositivo (não sincronizada)', className: 'text-muted-foreground' },
  'other-account': { icon: UserRound, label: 'Vinculada a outra conta Google', className: 'text-muted-foreground' },
} as const

/** Receive the note's ID, so that the same functions serve every row. */
export interface NoteRowActions {
  open(id: string): void
  openInNewTab(id: string): void
  rename(id: string): void
  move(id: string): void
  moveToRoot(id: string): void
  duplicate(id: string): void
  remove(id: string): void
  link(id: string): void
}

interface NoteListItemProps {
  id: string
  /** As shown (see `displayName.ts`), not the stored title. */
  name: string
  /** With the folders around it, for the tooltip. */
  path: string
  /** Null = root. */
  folderId: string | null
  depth: number
  active: boolean
  badge: NoteBadge
  /** There is somewhere to move it to, and folders to line up with. */
  hasFolders: boolean
  showIcons: boolean
  /** Only folders have arrows: here it is about lining up with them. */
  showArrows: boolean
  draggable: boolean
  /** Offered for local-only notes while an account is connected. */
  linkLabel?: string
  /** Opened from a file of this computer: deleting it is "removing it from DrivePad" (the file stays). */
  fromFile?: boolean
  actions: NoteRowActions
}

/** Only plain values as props: saving the text of a note never re-renders its row. */
export const NoteListItem = memo(function NoteListItem({
  id,
  name,
  path,
  folderId,
  depth,
  active,
  badge,
  hasFolders,
  showIcons,
  showArrows,
  draggable,
  linkLabel,
  fromFile = false,
  actions,
}: NoteListItemProps) {
  const [menuOpen, setMenuOpen] = useState(false)
  const shown = badge ? BADGES[badge] : null
  return (
    <li className="group/item relative" data-drop-folder={folderId ?? ''}>
      <div
        role="button"
        tabIndex={0}
        data-row
        data-drag={`note:${id}`}
        draggable={draggable}
        aria-current={active ? 'true' : undefined}
        onClick={() => actions.open(id)}
        onContextMenu={(e) => {
          e.preventDefault()
          setMenuOpen(true)
        }}
        onKeyDown={(e) =>
          onRowKeyDown(e, { Enter: () => actions.open(id), F2: () => actions.rename(id), Delete: () => actions.remove(id) })
        }
        style={indent(depth, hasFolders && showArrows ? NOTE_BASE_WITH_ARROWS : ROW_BASE)}
        className={cn(
          ROW_CLASS,
          LINE_CLASS,
          active && 'bg-accent before:absolute before:top-1/2 before:left-0 before:h-4 before:w-[3px] before:-translate-y-1/2 before:rounded-full before:bg-primary',
        )}
      >
        {showIcons && <FileText aria-hidden className="size-4 shrink-0 text-muted-foreground" />}
        <span title={path} className={cn('truncate text-sm', active && 'font-medium')}>
          {name}
        </span>
        {shown && (
          <span title={shown.label} className={cn('shrink-0', shown.className)}>
            <shown.icon aria-hidden className="size-3" />
            <span className="sr-only">{shown.label}</span>
          </span>
        )}
      </div>
      <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon-xs" aria-label={`Ações de ${name}`} className={ACTIONS_CLASS}>
            <MoreHorizontal />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-40 max-w-72">
          <DropdownMenuItem onSelect={() => actions.openInNewTab(id)}>
            <SquareArrowOutUpRight /> Abrir em nova aba
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => actions.rename(id)}>
            <Pencil /> Renomear <DropdownMenuShortcut>F2</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem disabled={!hasFolders} onSelect={() => actions.move(id)}>
            <FolderInput /> Mover para…
          </DropdownMenuItem>
          {folderId !== null && (
            <DropdownMenuItem onSelect={() => actions.moveToRoot(id)}>
              <Home /> Mover para raiz
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onSelect={() => actions.duplicate(id)}>
            <Copy /> Duplicar
          </DropdownMenuItem>
          {linkLabel && (
            <DropdownMenuItem onSelect={() => actions.link(id)}>
              <CloudUpload /> <span className="truncate">{linkLabel}</span>
            </DropdownMenuItem>
          )}
          <DropdownMenuItem variant="destructive" onSelect={() => actions.remove(id)}>
            <Trash2 /> {fromFile ? `${REMOVE_FROM_DRIVEPAD}…` : 'Excluir'} <DropdownMenuShortcut>Del</DropdownMenuShortcut>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  )
})
