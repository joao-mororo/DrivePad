import { PencilLine } from 'lucide-react'
import { useState, useSyncExternalStore } from 'react'
import { useWorkspace } from '@/app/providers/WorkspaceProvider'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { formatFull, formatRelative } from '@/utils/date'

/** The text ages: it is worked out again on every move of the caret, besides every change of the note. */
function subscribe(onChange: () => void) {
  document.addEventListener('selectionchange', onChange)
  return () => document.removeEventListener('selectionchange', onChange)
}

/** When the open note was last edited. On narrow screens it shortens to the time, and then to an icon. */
export function EditedIndicator() {
  const { activeNote } = useWorkspace()
  const updatedAt = activeNote?.updatedAt
  // As a string: nothing is drawn again while it stays the same.
  const relative = useSyncExternalStore(subscribe, () => (updatedAt === undefined ? null : formatRelative(updatedAt)))
  const [open, setOpen] = useState(false)
  if (updatedAt === undefined) return null

  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger asChild>
        <button
          type="button"
          data-edited
          className="flex h-7 min-w-6 cursor-default items-center justify-center gap-0.5 rounded-md px-0.5 text-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring sm:px-2"
          // There is no hovering on touch screens: a tap shows the details.
          onClick={(e) => {
            e.preventDefault()
            setOpen(true)
          }}
        >
          <PencilLine aria-hidden className="size-3.5 shrink-0 sm:hidden" />
          <span className="truncate max-[409px]:sr-only">
            <span className="max-sm:sr-only">Editado </span>
            {relative}
          </span>
        </button>
      </TooltipTrigger>
      <TooltipContent className="max-w-64">
        Editado {relative} ({formatFull(updatedAt)})
      </TooltipContent>
    </Tooltip>
  )
}
