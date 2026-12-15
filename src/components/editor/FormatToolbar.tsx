import type { Command, EditorView } from '@codemirror/view'
import {
  Bold,
  ChevronDown,
  Code,
  Heading,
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
  type LucideIcon,
} from 'lucide-react'
import type { ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { insertCodeBlock, insertRule, insertTable, setHeading, toggleBlock, toggleMark, type ActiveFormats } from '@/editor/visual/format'
import { cn } from '@/lib/utils'
import { shortcut } from '@/utils/platform'

interface FormatToolbarProps {
  view: EditorView | null
  formats: ActiveFormats | null
  disabled: boolean
  onLink(): void
}

export function FormatToolbar({ view, formats, disabled, onLink }: FormatToolbarProps) {
  const run = (command: Command) => () => {
    if (!view) return
    command(view)
    view.focus()
  }
  // Lists, titles and links make no sense inside a code block.
  const inCode = formats?.code ?? false
  const off = disabled || inCode

  const tool = (icon: LucideIcon, label: string, keys: string, active: boolean, onClick: () => void) => (
    <ToolButton icon={icon} label={label} keys={keys} active={active} disabled={off} onClick={onClick} />
  )
  return (
    <div
      role="toolbar"
      aria-label="Formatação"
      // Buttons never take the focus: the selection and the phone keyboard stay as they are.
      onMouseDown={(e) => e.preventDefault()}
      className="flex h-9 shrink-0 items-center gap-0.5 overflow-x-auto border-b px-3 [scrollbar-width:none] md:px-5"
    >
      <ToolMenu icon={Heading} label="Título" active={!!formats?.heading} disabled={off} view={view}>
        {[1, 2, 3, 4, 5, 6].map((level) => (
          <DropdownMenuCheckboxItem key={level} checked={formats?.heading === level} onSelect={run(setHeading(level))}>
            Título {level} <DropdownMenuShortcut>{shortcut('Mod', 'Alt', String(level))}</DropdownMenuShortcut>
          </DropdownMenuCheckboxItem>
        ))}
        <DropdownMenuCheckboxItem checked={!formats?.heading} onSelect={run(setHeading(0))}>
          Texto normal <DropdownMenuShortcut>{shortcut('Mod', 'Alt', '0')}</DropdownMenuShortcut>
        </DropdownMenuCheckboxItem>
      </ToolMenu>
      {tool(Bold, 'Negrito', shortcut('Mod', 'B'), !!formats?.marks.has('strong'), run(toggleMark('strong')))}
      {tool(Italic, 'Itálico', shortcut('Mod', 'I'), !!formats?.marks.has('em'), run(toggleMark('em')))}
      {tool(Strikethrough, 'Tachado', shortcut('Mod', 'Shift', 'X'), !!formats?.marks.has('strike'), run(toggleMark('strike')))}
      {tool(Code, 'Código', shortcut('Mod', 'E'), !!formats?.marks.has('code'), run(toggleMark('code')))}
      <Divider />
      {tool(List, 'Lista', shortcut('Mod', 'Shift', '8'), !!formats?.block.has('bullet'), run(toggleBlock('bullet')))}
      {tool(ListOrdered, 'Lista numerada', shortcut('Mod', 'Shift', '7'), !!formats?.block.has('ordered'), run(toggleBlock('ordered')))}
      {tool(ListChecks, 'Checklist', shortcut('Mod', 'Shift', '9'), !!formats?.block.has('task'), run(toggleBlock('task')))}
      {tool(TextQuote, 'Citação', '', !!formats?.block.has('quote'), run(toggleBlock('quote')))}
      <Divider />
      {tool(Link, 'Link', shortcut('Mod', 'K'), !!formats?.marks.has('link'), onLink)}
      <ToolMenu icon={Plus} label="Inserir" active={false} disabled={off} view={view}>
        <DropdownMenuItem onSelect={run(insertTable)}>
          <Table /> Tabela
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={run(insertCodeBlock)}>
          <SquareCode /> Bloco de código
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={run(insertRule)}>
          <Minus /> Separador
        </DropdownMenuItem>
      </ToolMenu>
    </div>
  )
}

const Divider = () => <span aria-hidden className="mx-1 h-4 w-px shrink-0 bg-border" />

function ToolButton({
  icon: Icon,
  label,
  keys,
  active,
  disabled,
  onClick,
}: {
  icon: LucideIcon
  label: string
  keys: string
  active: boolean
  disabled: boolean
  onClick(): void
}) {
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label={label}
      title={keys ? `${label} (${keys})` : label}
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
      className={cn('shrink-0', active && 'bg-accent text-primary')}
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
  view,
  children,
}: {
  icon: LucideIcon
  label: string
  active: boolean
  disabled: boolean
  view: EditorView | null
  children: ReactNode
}) {
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="sm" aria-label={label} title={label} disabled={disabled} className={cn('shrink-0 gap-0.5 px-1.5', active && 'bg-accent text-primary')}>
          <Icon />
          <ChevronDown className="size-3 opacity-60" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        className="min-w-48"
        onCloseAutoFocus={(e) => {
          e.preventDefault()
          view?.focus()
        }}
      >
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
