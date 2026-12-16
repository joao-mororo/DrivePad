import { useEffect, useRef, useState, type DragEvent } from 'react'
import { folderMoveError, folderPath, noteMoveError } from '@/features/folders/folderRules'
import type { FolderWorkspace, MovableItem } from '@/features/folders/useFolderWorkspace'
import type { Note } from '@/types/note'

/** Our own type: dropping on the editor or on another program does nothing. */
const MIME = 'application/x-drivepad-item'
/** Hovering a closed folder for this long opens it. Opening is not moving: only the drop moves. */
const EXPAND_AFTER_MS = 700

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

  const leave = () => {
    clearTimeout(timer.current)
    setTarget(null)
  }
  const end = () => {
    leave()
    setItem(null)
  }

  // If the dragged row goes away meanwhile (deleted by a sync), it never gets its `dragend`.
  const dragging = item !== null
  useEffect(() => {
    if (!dragging) return
    const reset = () => {
      clearTimeout(timer.current)
      setTarget(null)
      setItem(null)
    }
    const events = ['dragend', 'drop', 'pointerdown'] as const
    for (const event of events) window.addEventListener(event, reset)
    return () => {
      clearTimeout(timer.current)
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
    return { folderId, error, label: folderPath(folders.map, folderId) }
  }

  const folderAt = (event: DragEvent): string | null | undefined => {
    const el = (event.target as Element).closest<HTMLElement>('[data-drop-folder]')
    return el ? el.dataset.dropFolder || null : undefined
  }

  return {
    item,
    target,
    handlers: {
      onDragStart(event: DragEvent) {
        const [type, id] = (event.target as HTMLElement).dataset?.drag?.split(':') ?? []
        if ((type !== 'note' && type !== 'folder') || !id) return
        event.dataTransfer.setData(MIME, id)
        event.dataTransfer.effectAllowed = 'move'
        setItem({ type, id })
      },
      onDragOver(event: DragEvent) {
        if (!item) return // a file, or text from elsewhere: not for us
        const folderId = folderAt(event)
        if (folderId === undefined) return
        let current = target
        if (!current || current.folderId !== folderId) {
          current = describe(item, folderId)
          setTarget(current)
          clearTimeout(timer.current)
          if (folderId !== null && folderId !== item.id && !folders.expanded.has(folderId)) {
            timer.current = setTimeout(() => folders.setExpanded([folderId], true), EXPAND_AFTER_MS)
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
        end()
        if (allowed) void folders.move(moved, folderId)
      },
      onDragEnd: end,
    },
  }
}
