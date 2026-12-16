import type { CSSProperties, KeyboardEvent } from 'react'

/**
 * Each level moves the whole row (arrow, icon and title together) to the right.
 * The first levels take a full step; the deeper ones a smaller one, up to a
 * limit, or there would be no room left for the name.
 */
const STEP = 14
const FULL_LEVELS = 4
const DEEP_STEP = 6
const MAX_LEVEL = 8
export function indent(depth: number, base: number): CSSProperties {
  const level = Math.min(depth, MAX_LEVEL)
  return { paddingLeft: base + Math.min(level, FULL_LEVELS) * STEP + Math.max(level - FULL_LEVELS, 0) * DEEP_STEP }
}

/** Where a row starts, at the top level: at the arrow, the icon or the title, whichever comes first. */
export const ROW_BASE = 6
/**
 * While folders show arrows, a note starts where their icons or titles do (the
 * 20px arrow and the 6px gap after it). Otherwise it would be further left than
 * the folder it is in.
 */
export const NOTE_BASE_WITH_ARROWS = ROW_BASE + 26

/** Folders and notes: one line, the same height. */
export const LINE_CLASS = 'flex h-8 items-center gap-1.5 pr-9 pointer-coarse:h-10'

export const ROW_CLASS =
  'relative w-full cursor-default rounded-md text-left outline-none transition-colors select-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring'

export const ACTIONS_CLASS =
  'absolute top-1/2 right-1.5 -translate-y-1/2 opacity-0 group-hover/item:opacity-100 focus-visible:opacity-100 aria-expanded:opacity-100 pointer-coarse:opacity-100'

/**
 * Rows are `role="button"` elements, not <button>: Firefox does not start a drag
 * from inside a <button>. The keyboard behavior of a button is added here.
 */
export function onRowKeyDown(event: KeyboardEvent<HTMLElement>, keys: Record<string, (() => void) | undefined>) {
  if (event.ctrlKey || event.metaKey || event.altKey) return
  const action = keys[event.key === ' ' ? 'Enter' : event.key]
  if (!action) return
  event.preventDefault()
  action()
}
