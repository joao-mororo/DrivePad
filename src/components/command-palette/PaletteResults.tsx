import { memo, useEffect, useRef, type ReactNode } from 'react'
import { Clock, Ellipsis, FileText, Folder, History, Home } from 'lucide-react'
import { indent } from '@/components/folders/rowStyles'
import { Button } from '@/components/ui/button'
import type { AppCommand } from '@/features/command-palette/commands'
import { highlight } from '@/features/command-palette/match'
import { optionId, RESULTS_ID, type PaletteItem, type PaletteSection } from '@/features/command-palette/paletteSections'
import { cn } from '@/lib/utils'

export type NoteItem = Extract<PaletteItem, { type: 'note' }>

export interface PaletteResultsProps {
  sections: readonly PaletteSection[]
  terms: readonly string[]
  selectedKey: string | null
  isActive?(command: AppCommand): boolean
  onSelect(key: string): void
  onChoose(item: PaletteItem): void
  /** Absent = notes have no actions here. */
  onActions?(item: NoteItem): void
}

export function PaletteResults({ sections, terms, selectedKey, isActive, onSelect, onChoose, onActions }: PaletteResultsProps) {
  const list = useRef<HTMLDivElement>(null)
  const firstKey = sections[0]?.items[0]?.key

  useEffect(() => {
    // Back to the first one: its heading shows too.
    if (selectedKey === firstKey) list.current?.scrollTo?.({ top: 0 })
    else list.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' })
  }, [selectedKey, firstKey])

  return (
    <div
      ref={list}
      id={RESULTS_ID}
      role="listbox"
      aria-label="Resultados"
      className="max-h-[min(24rem,45dvh)] overflow-y-auto overscroll-contain p-1.5 sm:max-h-[min(24rem,60dvh)]"
    >
      {sections.length === 0 && <p className="px-3 py-6 text-center text-sm text-muted-foreground">Nenhum resultado encontrado.</p>}
      {sections.map((section) => (
        <div key={section.title} role="group" aria-label={section.title} className="not-first:mt-1.5">
          <div aria-hidden className="px-2.5 py-1 text-xs text-muted-foreground">
            {section.title}
          </div>
          {section.items.map((item) => (
            <div
              key={item.key}
              id={optionId(item)}
              role="option"
              aria-selected={item.key === selectedKey}
              aria-disabled={disabled(item) || undefined}
              // Not when the list scrolls under a pointer that is standing still.
              onMouseMove={(e) => !disabled(item) && (e.movementX !== 0 || e.movementY !== 0) && onSelect(item.key)}
              onClick={() => onChoose(item)}
              onContextMenu={(e) => {
                if (item.type !== 'note' || !onActions) return
                e.preventDefault()
                onActions(item)
              }}
              style={item.type === 'destination' ? indent(item.destination.depth, 10) : undefined}
              className={cn(
                'group/option flex cursor-default items-start gap-2.5 rounded-md px-2.5 py-1.5 pointer-coarse:py-2.5',
                item.key === selectedKey && 'bg-accent',
              )}
            >
              <Row item={item} terms={terms} isActive={isActive} />
              {item.type === 'note' && onActions && (
                // Like in the sidebar: only on the row in use, and always where there is no pointer to hover with.
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  tabIndex={-1}
                  aria-label={`Ações de ${item.name}`}
                  className="-my-1 shrink-0 opacity-0 group-aria-selected/option:opacity-100 pointer-coarse:opacity-100"
                  onClick={(e) => {
                    e.stopPropagation()
                    onActions(item)
                  }}
                >
                  <Ellipsis />
                </Button>
              )}
            </div>
          ))}
        </div>
      ))}
    </div>
  )
}

const disabled = (item: PaletteItem) => item.type === 'destination' && item.destination.error !== null

function Row({ item, terms, isActive }: { item: PaletteItem; terms: readonly string[]; isActive?(command: AppCommand): boolean }) {
  if (item.type === 'command') {
    const { command } = item
    return (
      <Line
        icon={item.recent ? <History /> : <command.icon />}
        name={<Highlighted text={command.name} terms={terms} />}
        beside={item.detail ?? command.description}
        end={isActive?.(command) ? 'Ativo' : command.shortcut}
      />
    )
  }
  if (item.type === 'note') {
    return (
      <Line
        icon={item.recent ? <Clock /> : <FileText />}
        name={<Highlighted text={item.name} terms={terms} />}
        path={<Path path={item.path} terms={terms} />}
        below={item.snippet && <Highlighted text={item.snippet} terms={terms} />}
      />
    )
  }
  const path = item.path && <Highlighted text={item.path} terms={terms} />
  if (item.type === 'destination') {
    const { id, name, error } = item.destination
    return <Line icon={id === null ? <Home /> : <Folder />} name={<Highlighted text={name} terms={terms} />} beside={path} end={error} muted={error !== null} />
  }
  return <Line icon={<Folder />} name={<Highlighted text={item.folder.name} terms={terms} />} beside={path} />
}

/** When it does not fit, the folders farther from the note are the ones cut. (Not `truncate`: it would drop the space before the last `/`.) */
function Path({ path, terms }: { path: string; terms: readonly string[] }) {
  const last = Math.max(0, path.lastIndexOf(' / '))
  return (
    <p data-path title={path} className="flex text-xs whitespace-pre text-muted-foreground">
      {last > 0 && (
        <span className="min-w-0 overflow-hidden text-ellipsis">
          <Highlighted text={path.slice(0, last)} terms={terms} />
        </span>
      )}
      <span className={cn('shrink-0 overflow-hidden text-ellipsis', last > 0 ? 'max-w-[85%]' : 'max-w-full')}>
        <Highlighted text={path.slice(last)} terms={terms} />
      </span>
    </p>
  )
}

interface LineProps {
  icon: ReactNode
  name: ReactNode
  beside?: ReactNode
  end?: ReactNode
  /** On its own line, under the name. */
  path?: ReactNode
  below?: ReactNode
  muted?: boolean
}

function Line({ icon, name, beside, end, path, below, muted }: LineProps) {
  return (
    <>
      <span aria-hidden className="mt-0.5 shrink-0 text-muted-foreground [&_svg]:size-4">
        {icon}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className={cn('min-w-0 truncate text-sm', muted && 'text-muted-foreground')}>{name}</span>
          {beside && <span className="max-w-[50%] min-w-0 shrink-[2] truncate text-xs text-muted-foreground">{beside}</span>}
          {end && <span className="ml-auto max-w-[55%] shrink-0 truncate text-xs text-muted-foreground">{end}</span>}
        </div>
        {path}
        {below && <p data-snippet className="line-clamp-2 text-xs break-words text-muted-foreground sm:line-clamp-1 sm:break-all">{below}</p>}
      </div>
    </>
  )
}

/** Redone only for another text or search, not each time the selection moves. */
const Highlighted = memo(function Highlighted({ text, terms }: { text: string; terms: readonly string[] }) {
  if (terms.length === 0) return text
  return highlight(text, terms).map((part, i) =>
    part.hit ? (
      <mark key={i} className="bg-transparent font-semibold text-primary">
        {part.text}
      </mark>
    ) : (
      part.text
    ),
  )
})
