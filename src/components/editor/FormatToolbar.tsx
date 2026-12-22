import type { Command, EditorView } from '@codemirror/view'
import {
  BetweenHorizontalEnd,
  BetweenHorizontalStart,
  BetweenVerticalEnd,
  BetweenVerticalStart,
  Bold,
  ChevronDown,
  Code,
  Ellipsis,
  Heading,
  ImagePlus,
  Italic,
  Link,
  List,
  ListChecks,
  ListOrdered,
  Minus,
  Plus,
  SquareCode,
  Strikethrough,
  Table,
  TextQuote,
  Trash2,
  type LucideIcon,
} from 'lucide-react'
import { Fragment, useRef, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { insertCodeBlock, insertRule, insertTable, setHeading, toggleBlock, toggleMark, type ActiveFormats } from '@/editor/visual/format'
import { addColumn, addRow, deleteColumn, deleteRow, type TableState } from '@/editor/visual/tables'
import { useElementWidth } from '@/hooks/useElementWidth'
import { cn } from '@/lib/utils'
import { shortcut } from '@/utils/platform'

interface FormatToolbarProps {
  view: EditorView | null
  formats: ActiveFormats | null
  /** The table the caret is in: its menu shows only then. */
  table?: TableState | null
  disabled: boolean
  /** The bar shared with the title: its width, not the window's, decides how many tools are shown. */
  bar: HTMLElement | null
  onLink(): void
  /** Opens the file picker. */
  onImage?(): void
}

interface Tool {
  icon: LucideIcon
  label: string
  keys: string
  active: boolean
  onClick(): void
  /** Goes to "Mais formatação" when the bar is narrower than this. */
  minBar: number
}

/** Below these widths the tools would leave too little of the title. */
const ALL = 640
const MEDIUM = 440
const SMALL = 360

export function FormatToolbar({ view, formats, table, disabled, bar, onLink, onImage }: FormatToolbarProps) {
  const width = useElementWidth(bar) ?? Infinity
  const linkAfterMenu = useRef(false)
  const run = (command: Command) => () => {
    if (!view) return
    command(view)
    view.focus()
  }
  // Lists, titles and links make no sense inside a code block.
  const inCode = formats?.code ?? false
  const off = disabled || inCode

  const tool = (icon: LucideIcon, label: string, keys: string, active: boolean | undefined, onClick: () => void, minBar: number): Tool => ({
    icon,
    label,
    keys,
    active: !!active,
    onClick,
    minBar,
  })
  const { marks, block } = formats ?? {}
  const link = tool(Link, 'Link', shortcut('Mod', 'K'), marks?.has('link'), onLink, MEDIUM)
  const groups: Tool[][] = [
    [
      tool(Bold, 'Negrito', shortcut('Mod', 'B'), marks?.has('strong'), run(toggleMark('strong')), 0),
      tool(Italic, 'Itálico', shortcut('Mod', 'I'), marks?.has('em'), run(toggleMark('em')), SMALL),
      tool(Strikethrough, 'Tachado', shortcut('Mod', 'Shift', 'X'), marks?.has('strike'), run(toggleMark('strike')), ALL),
      tool(Code, 'Código', shortcut('Mod', 'E'), marks?.has('code'), run(toggleMark('code')), ALL),
    ],
    [
      tool(List, 'Lista', shortcut('Mod', 'Shift', '8'), block?.has('bullet'), run(toggleBlock('bullet')), MEDIUM),
      tool(ListOrdered, 'Lista numerada', shortcut('Mod', 'Shift', '7'), block?.has('ordered'), run(toggleBlock('ordered')), ALL),
      tool(ListChecks, 'Checklist', shortcut('Mod', 'Shift', '9'), block?.has('task'), run(toggleBlock('task')), SMALL),
      tool(TextQuote, 'Citação', '', block?.has('quote'), run(toggleBlock('quote')), ALL),
    ],
    [link],
  ]
  const hidden = groups.flat().filter((t) => width < t.minBar)
  // With few tools left, dividers only take room.
  const dividerBefore = [false, width >= MEDIUM, width >= ALL]

  const insertItems = (
    <>
      {onImage && (
        <DropdownMenuItem onSelect={onImage}>
          <ImagePlus /> Imagem…
        </DropdownMenuItem>
      )}
      <DropdownMenuItem onSelect={run(insertTable)}>
        <Table /> Tabela
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={run(insertCodeBlock)}>
        <SquareCode /> Bloco de código
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={run(insertRule)}>
        <Minus /> Separador
      </DropdownMenuItem>
    </>
  )
  return (
    <div
      role="toolbar"
      aria-label="Formatação"
      // Buttons never take the focus: the selection and the phone keyboard stay as they are.
      onMouseDown={(e) => e.preventDefault()}
      // The icons, not the edges of the buttons, line up with the padding of the bar.
      className="-mr-1.5 flex items-center gap-0.5"
    >
      <ToolMenu icon={Heading} label="Título" active={!!formats?.heading} disabled={off} onClosed={() => view?.focus()}>
        {[1, 2, 3, 4, 5, 6].map((level) => (
          <DropdownMenuCheckboxItem key={level} checked={formats?.heading === level} onSelect={run(setHeading(level))}>
            Título {level} <DropdownMenuShortcut>{shortcut('Mod', 'Alt', String(level))}</DropdownMenuShortcut>
          </DropdownMenuCheckboxItem>
        ))}
        <DropdownMenuCheckboxItem checked={!formats?.heading} onSelect={run(setHeading(0))}>
          Texto normal <DropdownMenuShortcut>{shortcut('Mod', 'Alt', '0')}</DropdownMenuShortcut>
        </DropdownMenuCheckboxItem>
      </ToolMenu>
      {groups.map((group, i) => (
        <Fragment key={i}>
          {dividerBefore[i] && <Divider />}
          {group.map((t) => width >= t.minBar && <ToolButton key={t.label} {...t} disabled={off} />)}
        </Fragment>
      ))}
      {table && (
        <ToolMenu icon={Table} label="Tabela" active={false} disabled={disabled} align="end" onClosed={() => view?.focus()}>
          <TableMenuItems table={table} run={run} />
        </ToolMenu>
      )}
      {hidden.length === 0 ? (
        <ToolMenu icon={Plus} label="Inserir" active={false} disabled={off} align="end" onClosed={() => view?.focus()}>
          {insertItems}
        </ToolMenu>
      ) : (
        <ToolMenu
          icon={Ellipsis}
          label="Mais formatação"
          active={hidden.some((t) => t.active)}
          disabled={off}
          align="end"
          arrow={false}
          onClosed={() => {
            // The link dialog opens once the menu is gone: otherwise both would dispute the focus.
            if (linkAfterMenu.current) onLink()
            else view?.focus()
            linkAfterMenu.current = false
          }}
        >
          {hidden.map((t) => (
            <DropdownMenuCheckboxItem
              key={t.label}
              checked={t.active}
              className="whitespace-nowrap"
              onSelect={t === link ? () => void (linkAfterMenu.current = true) : t.onClick}
            >
              <t.icon /> {t.label}
              {t.keys && <DropdownMenuShortcut className="pl-4 pointer-coarse:hidden">{t.keys}</DropdownMenuShortcut>}
            </DropdownMenuCheckboxItem>
          ))}
          <DropdownMenuSeparator />
          {insertItems}
        </ToolMenu>
      )}
    </div>
  )
}

/** The operations on the table the caret is in: in the toolbar's "Tabela" menu and in the one of the right click. */
export function TableMenuItems({ table, run }: { table: TableState; run(command: Command): () => void }) {
  return (
    <>
      <DropdownMenuItem onSelect={run(addColumn('left'))}>
        <BetweenVerticalStart /> Inserir coluna à esquerda
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={run(addColumn('right'))}>
        <BetweenVerticalEnd /> Inserir coluna à direita
      </DropdownMenuItem>
      <DropdownMenuItem disabled={table.columns <= 1} onSelect={run(deleteColumn)}>
        <Trash2 /> Excluir coluna
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      {/* Nothing goes above the header: it would become the header. */}
      <DropdownMenuItem disabled={table.header} onSelect={run(addRow('above'))}>
        <BetweenHorizontalStart /> Inserir linha acima
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={run(addRow('below'))}>
        <BetweenHorizontalEnd /> Inserir linha abaixo
      </DropdownMenuItem>
      <DropdownMenuItem disabled={table.header} onSelect={run(deleteRow)}>
        <Trash2 /> Excluir linha
      </DropdownMenuItem>
    </>
  )
}

const Divider = () => <span aria-hidden className="mx-1 h-4 w-px shrink-0 bg-border" />

function ToolButton({ icon: Icon, label, keys, active, disabled, onClick }: Tool & { disabled: boolean }) {
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label={label}
      title={keys ? `${label} (${keys})` : label}
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
      className={cn('shrink-0 pointer-coarse:size-8', active && 'bg-accent text-primary')}
    >
      <Icon />
    </Button>
  )
}

function ToolMenu({
  icon: Icon,
  label,
  active,
  disabled,
  align = 'start',
  arrow = true,
  onClosed,
  children,
}: {
  icon: LucideIcon
  label: string
  active: boolean
  disabled: boolean
  align?: 'start' | 'end'
  arrow?: boolean
  /** The menu is gone: the focus has to go somewhere. */
  onClosed(): void
  children: ReactNode
}) {
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="sm" aria-label={label} title={label} disabled={disabled} className={cn('shrink-0 gap-0.5 px-1.5 pointer-coarse:h-8 pointer-coarse:min-w-8', active && 'bg-accent text-primary')}>
          <Icon />
          {arrow && <ChevronDown className="size-3 opacity-60" />}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align={align}
        className="w-auto min-w-48"
        onCloseAutoFocus={(e) => {
          e.preventDefault()
          onClosed()
        }}
      >
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
