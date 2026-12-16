import type { CSSProperties, KeyboardEvent } from 'react'

/** Deep levels stop indenting, or there would be no room left for the name. */
const MAX_INDENT = 8

/** Folders and notes: one line, the same height. */
export const LINE_CLASS = 'flex h-8 items-center gap-1.5 pr-9 pointer-coarse:h-10'

export const indent = (depth: number, base: number): CSSProperties => ({ paddingLeft: base + Math.min(depth, MAX_INDENT) * 14 })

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
