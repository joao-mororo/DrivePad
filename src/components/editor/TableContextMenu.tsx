import type { Command, EditorView } from '@codemirror/view'
import { TableMenuItems } from '@/components/editor/FormatToolbar'
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import type { TableState } from '@/editor/visual/tables'

export interface TableMenuAt {
  x: number
  y: number
  table: TableState
}

/**
 * The table operations at the pointer, for a right click on a table. The same items as the toolbar's menu, on a
 * point of the window. Like the browser's own, it opens to the right of the pointer, going down from it; near an edge of
 * the window it opens to the left, or higher up, so that all of it shows. Modal,
 * like the browser's own: it keeps the focus until it is closed (Escape, a click outside, or an item).
 */
export function TableContextMenu({ view, at, onClose }: { view: EditorView | null; at: TableMenuAt | null; onClose(): void }) {
  const run = (command: Command) => () => {
    if (view) command(view)
  }
  return (
    <DropdownMenu open={at !== null} onOpenChange={(open) => !open && onClose()}>
      <DropdownMenuTrigger asChild>
        <span aria-hidden data-table-menu-anchor="" style={{ position: 'fixed', left: at?.x ?? 0, top: at?.y ?? 0, width: 0, height: 0 }} />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        aria-label="Tabela"
        side="right"
        align="start"
        sideOffset={2}
        collisionPadding={8}
        sticky="always"
        className="w-auto min-w-48"
        onCloseAutoFocus={(e) => {
          // Back to the text, where the caret is.
          e.preventDefault()
          view?.focus()
        }}
      >
        {at && <TableMenuItems table={at.table} run={run} />}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
