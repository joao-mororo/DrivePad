import { useEffect, useRef, useState, type DragEvent } from 'react'
import { ancestryOf, folderMoveError, folderPath, noteMoveError } from '@/features/folders/folderRules'
import type { FolderWorkspace, MovableItem } from '@/features/folders/useFolderWorkspace'
import type { Note } from '@/types/note'

/** Our own type: dropping on the editor or on another program does nothing. */
const MIME = 'application/x-drivepad-item'
/** Hovering a closed folder for this long opens it. Opening is not moving: only the drop moves. */
const EXPAND_AFTER_MS = 700
/** The strip at the bottom may appear right under the pointer: letting go there at once is not a choice of destination. */
const STRIP_MIN_DISTANCE = 24
/** Near the top or bottom of the list, it scrolls by one row at a time. */
const SCROLL_EDGE = 28
const SCROLL_STEP = 33
const SCROLL_EVERY_MS = 60

export interface DropTarget {
  folderId: string | null
  /** Why it cannot be dropped here. */
  error: string | null
  label: string
}

/**
 * Native drag and drop for the sidebar, handled once for the whole list: rows
 * only say what they are (`data-drag`) and which folder they stand for
 * (`data-drop-folder`, empty = root).
 */
export function useTreeDrag(folders: FolderWorkspace, notes: readonly Note[]) {
  const [item, setItem] = useState<MovableItem | null>(null)
  const [target, setTarget] = useState<DropTarget | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const start = useRef({ x: 0, y: 0 })
  const scrolled = useRef({ top: -1, at: 0 })
  /** Folders opened by hovering, in this drag. */
  const opened = useRef<string[]>([])

  const leave = () => {
    clearTimeout(timer.current)
    setTarget(null)
  }
  /** Folders opened only to look for a place are closed again, except on the way to where the item went. */
  const end = (destination: string | null = null) => {
    leave()
    setItem(null)
    const kept = new Set(ancestryOf(folders.map, destination).map((f) => f.id))
    const toClose = opened.current.filter((id) => !kept.has(id))
    opened.current = []
    if (toClose.length > 0) folders.setExpanded(toClose, false)
  }
  const latestEnd = useRef(end)
  useEffect(() => {
    latestEnd.current = end
  })

  // If the dragged row goes away meanwhile (deleted by a sync), it never gets its `dragend`.
  const dragging = item !== null
  useEffect(() => {
    if (!dragging) return
    const reset = () => latestEnd.current()
    const events = ['dragend', 'drop', 'pointerdown'] as const
    for (const event of events) window.addEventListener(event, reset)
    // On narrow windows a notification would cover the strip at the bottom (see the styles).
    document.documentElement.toggleAttribute('data-dragging-item', true)
    return () => {
      clearTimeout(timer.current)
      document.documentElement.toggleAttribute('data-dragging-item', false)
      for (const event of events) window.removeEventListener(event, reset)
    }
  }, [dragging])

  const describe = (moved: MovableItem, folderId: string | null): DropTarget => {
    const source = moved.type === 'note' ? notes.find((n) => n.id === moved.id) : folders.map.get(moved.id)
    const error = !source
      ? 'Este item não existe mais.'
      : 'title' in source
        ? noteMoveError(source, folderId, folders.map)
        : folderMoveError(source, folderId, folders.map)
    return { folderId, error, label: folderId === null ? 'a raiz' : folderPath(folders.map, folderId) }
  }

  const folderAt = (event: DragEvent): string | null | undefined => {
    const el = (event.target as Element).closest<HTMLElement>('[data-drop-folder]')
    if (!el) return undefined
    const { x, y } = start.current
    if ('dropStrip' in el.dataset && Math.hypot(event.clientX - x, event.clientY - y) < STRIP_MIN_DISTANCE) return undefined
    return el.dataset.dropFolder || null
  }

  /** Some browsers do not scroll a list by themselves during a drag. Where they do, the position has already changed. */
  const scrollAtEdge = (event: DragEvent) => {
    const list = (event.target as Element).closest<HTMLElement>('[data-scroll-list]')
    if (!list) return
    const { top, bottom } = list.getBoundingClientRect()
    const direction = event.clientY < top + SCROLL_EDGE ? -1 : event.clientY > bottom - SCROLL_EDGE ? 1 : 0
    const last = scrolled.current
    const now = Date.now()
    if (direction === 0 || now - last.at < SCROLL_EVERY_MS) return
    if (last.top === list.scrollTop) list.scrollTop += direction * SCROLL_STEP
    scrolled.current = { top: list.scrollTop, at: now }
  }

  return {
    item,
    target,
    /** The dragged item is not directly in the root yet. */
    rootAllowed: item !== null && describe(item, null).error === null,
    handlers: {
      onDragStart(event: DragEvent) {
        const [type, id] = (event.target as HTMLElement).dataset?.drag?.split(':') ?? []
        if ((type !== 'note' && type !== 'folder') || !id) return
        event.dataTransfer.setData(MIME, id)
        event.dataTransfer.effectAllowed = 'move'
        start.current = { x: event.clientX, y: event.clientY }
        opened.current = []
        setItem({ type, id })
      },
      onDragOver(event: DragEvent) {
        if (!item) return // a file, or text from elsewhere: not for us
        scrollAtEdge(event)
        const folderId = folderAt(event)
        if (folderId === undefined) return leave() // between rows or at the edges: nowhere
        let current = target
        if (!current || current.folderId !== folderId) {
          current = describe(item, folderId)
          setTarget(current)
          clearTimeout(timer.current)
          if (folderId !== null && folderId !== item.id && !folders.expanded.has(folderId)) {
            timer.current = setTimeout(() => {
              opened.current.push(folderId)
              folders.setExpanded([folderId], true)
            }, EXPAND_AFTER_MS)
          }
        }
        if (current.error) return // not cancelled: the browser shows "not allowed" and refuses the drop
        event.preventDefault()
        event.dataTransfer.dropEffect = 'move'
      },
      onDragLeave(event: DragEvent) {
        // Between two rows of the list it only changes target; this is for leaving it.
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) leave()
      },
      onDrop(event: DragEvent) {
        const folderId = folderAt(event)
        if (!item || folderId === undefined) return
        event.preventDefault()
        const moved = item
        const allowed = describe(moved, folderId).error === null
        end(allowed ? folderId : null)
        if (allowed) void folders.move(moved, folderId)
      },
      onDragEnd: () => end(),
    },
  }
}
