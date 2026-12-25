import { memo, useRef, useState } from 'react'
import { ChevronRight, CloudUpload, FilePlus2, Folder as FolderIcon, FolderArchive, FolderInput, FolderOpen, FolderPlus, HardDrive, MoreHorizontal, Pencil, Trash2, UserRound } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/utils'
import { ACTIONS_CLASS, indent, LINE_CLASS, onRowKeyDown, ROW_BASE, ROW_CLASS } from './rowStyles'

export interface FolderRowActions {
  toggle(id: string, expanded: boolean): void
  createNote(id: string): void
  createIn(id: string): void
  rename(id: string): void
  move(id: string): void
  remove(id: string): void
  link(id: string): void
  downloadZip(id: string): void
}

interface FolderRowProps {
  id: string
  name: string
  /** With the folders around it, for the tooltip. */
  path: string
  depth: number
  expanded: boolean
  hasChildren: boolean
  count: number
  holdsActive: boolean
  badge: 'local-only' | 'other-account' | null
  /** Label of the "start syncing" action, when it applies. */
  linkLabel?: string
  showIcons: boolean
  showArrows: boolean
  draggable: boolean
  /** An item is over it: can it be dropped here? */
  drop: 'valid' | 'invalid' | null
  actions: FolderRowActions
}

const BADGES = {
  'local-only': { icon: HardDrive, label: 'Só neste dispositivo (não sincronizada)' },
  'other-account': { icon: UserRound, label: 'Vinculada a outra conta Google' },
} as const

/** Only plain values as props, so that typing in the editor never re-renders the tree. */
export const FolderRow = memo(function FolderRow(props: FolderRowProps) {
  const { id, name, path, depth, expanded, hasChildren, count, holdsActive, badge, linkLabel, showIcons, showArrows, draggable, drop, actions } = props
  const [menuOpen, setMenuOpen] = useState(false)
  const creating = useRef(false)
  const shown = badge ? BADGES[badge] : null
  const Icon = expanded ? FolderOpen : FolderIcon
  const toggle = () => actions.toggle(id, !expanded)

  return (
    <li className="group/item relative" data-drop-folder={id}>
      <div
        role="button"
        tabIndex={0}
        data-row
        data-drag={`folder:${id}`}
        draggable={draggable}
        aria-expanded={expanded}
        aria-label={`Pasta ${name}, ${count === 1 ? '1 anotação' : `${count} anotações`}`}
        onClick={toggle}
        onContextMenu={(e) => {
          e.preventDefault()
          setMenuOpen(true)
        }}
        onKeyDown={(e) =>
          onRowKeyDown(e, {
            Enter: toggle,
            F2: () => actions.rename(id),
            Delete: () => actions.remove(id),
            ArrowRight: expanded ? undefined : toggle,
            ArrowLeft: expanded ? toggle : undefined,
          })
        }
        style={indent(depth, ROW_BASE)}
        className={cn(
          ROW_CLASS,
          LINE_CLASS,
          drop === 'valid' && 'bg-primary/10 ring-2 ring-primary ring-inset',
          drop === 'invalid' && 'ring-2 ring-destructive/50 ring-inset',
        )}
      >
        {showArrows && (
          <span
            aria-hidden
            className={cn('grid size-5 shrink-0 place-items-center', !hasChildren && 'opacity-30')}
          >
            <ChevronRight className={cn('size-3.5 text-muted-foreground transition-transform', expanded && 'rotate-90')} />
          </span>
        )}
        {showIcons && <Icon aria-hidden className={cn('size-4 shrink-0 text-muted-foreground', holdsActive && 'text-primary')} />}
        {/* Without the icon, it is the title that shows that the open note is in here. */}
        <span title={path} className={cn('truncate text-sm', !showIcons && holdsActive && 'font-medium text-primary')}>
          {name}
        </span>
        {shown && (
          <span title={shown.label} className="shrink-0 text-muted-foreground">
            <shown.icon aria-hidden className="size-3" />
          </span>
        )}
        {count > 0 && <span className="ml-auto shrink-0 text-xs text-muted-foreground tabular-nums">{count}</span>}
      </div>
      <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon-xs" aria-label={`Ações da pasta ${name}`} className={ACTIONS_CLASS}>
            <MoreHorizontal />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="min-w-40 max-w-72"
          onCloseAutoFocus={(e) => {
            // The new note takes the focus: giving it back to the menu button would interrupt the typing.
            if (creating.current) e.preventDefault()
            creating.current = false
          }}
        >
          <DropdownMenuItem
            onSelect={() => {
              creating.current = true
              actions.createNote(id)
            }}
          >
            <FilePlus2 /> Novo arquivo
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => actions.createIn(id)}>
            <FolderPlus /> Nova subpasta
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => actions.rename(id)}>
            <Pencil /> Renomear <DropdownMenuShortcut>F2</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => actions.move(id)}>
            <FolderInput /> Mover para…
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => actions.downloadZip(id)}>
            <FolderArchive /> Baixar como ZIP
          </DropdownMenuItem>
          {linkLabel && (
            <DropdownMenuItem onSelect={() => actions.link(id)}>
              <CloudUpload /> <span className="truncate">{linkLabel}</span>
            </DropdownMenuItem>
          )}
          <DropdownMenuItem variant="destructive" onSelect={() => actions.remove(id)}>
            <Trash2 /> Excluir <DropdownMenuShortcut>Del</DropdownMenuShortcut>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  )
})
