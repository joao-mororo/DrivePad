import { CloudUpload, Copy, HardDrive, MoreHorizontal, Pencil, Trash2, TriangleAlert, UserRound } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/utils'
import type { Note } from '@/types/note'
import { formatFull, formatRelative } from '@/utils/date'

/** Sync situation worth showing next to the title. */
export type NoteBadge = 'conflict' | 'local-only' | 'other-account' | null

interface NoteListItemProps {
  note: Note
  active: boolean
  badge?: NoteBadge
  onOpen(): void
  onRename(): void
  onDuplicate(): void
  onDelete(): void
  /** Offered for local-only notes while an account is connected: label + action. */
  link?: { label: string; onSelect(): void }
}

const BADGES = {
  conflict: { icon: TriangleAlert, label: 'Conflito de sincronização', className: 'text-amber-600 dark:text-amber-400' },
  'local-only': { icon: HardDrive, label: 'Só neste dispositivo (não sincronizada)', className: 'text-muted-foreground' },
  'other-account': { icon: UserRound, label: 'Vinculada a outra conta Google', className: 'text-muted-foreground' },
} as const

function preview(content: string): string {
  const line = content.split('\n', 3).find((l) => l.trim()) ?? ''
  return line.trim().slice(0, 80)
}

export function NoteListItem({ note, active, badge = null, onOpen, onRename, onDuplicate, onDelete, link }: NoteListItemProps) {
  const shown = badge ? BADGES[badge] : null
  return (
    <li className="group/item relative">
      <button
        type="button"
        aria-current={active ? 'true' : undefined}
        onClick={onOpen}
        onKeyDown={(e) => {
          if (e.key === 'F2') {
            e.preventDefault()
            onRename()
          } else if (e.key === 'Delete') {
            e.preventDefault()
            onDelete()
          }
        }}
        className={cn(
          'flex w-full flex-col gap-0.5 rounded-md py-1.5 pr-9 pl-3 text-left outline-none transition-colors',
          'hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring',
          active && 'bg-accent before:absolute before:top-1/2 before:left-0 before:h-4 before:w-[3px] before:-translate-y-1/2 before:rounded-full before:bg-primary',
        )}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <span className={cn('truncate text-sm', active && 'font-medium')}>{note.title}</span>
          {shown && (
            <span title={shown.label} className={cn('shrink-0', shown.className)}>
              <shown.icon aria-hidden className="size-3" />
              <span className="sr-only">{shown.label}</span>
            </span>
          )}
        </span>
        <span className="flex gap-1.5 truncate text-xs text-muted-foreground">
          <time dateTime={new Date(note.updatedAt).toISOString()} title={formatFull(note.updatedAt)} className="shrink-0">
            {formatRelative(note.updatedAt)}
          </time>
          {preview(note.content) && <span className="truncate">· {preview(note.content)}</span>}
        </span>
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={`Ações de ${note.title}`}
            className="absolute top-1/2 right-1.5 -translate-y-1/2 opacity-0 group-hover/item:opacity-100 focus-visible:opacity-100 aria-expanded:opacity-100 pointer-coarse:opacity-100"
          >
            <MoreHorizontal />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-40 max-w-72">
          <DropdownMenuItem onSelect={onRename}>
            <Pencil /> Renomear <DropdownMenuShortcut>F2</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={onDuplicate}>
            <Copy /> Duplicar
          </DropdownMenuItem>
          {link && (
            <DropdownMenuItem onSelect={link.onSelect}>
              <CloudUpload /> <span className="truncate">{link.label}</span>
            </DropdownMenuItem>
          )}
          <DropdownMenuItem variant="destructive" onSelect={onDelete}>
            <Trash2 /> Excluir <DropdownMenuShortcut>Del</DropdownMenuShortcut>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  )
}
