import type { EditorSurface } from '@/editor/surface'

/** Clipboard commands of the Edit menu. They always carry the document's source text. */
const selected = (surface: EditorSurface) => {
  const { start, end } = surface.getSelection()
  return surface.getText().slice(start, end)
}

export async function cut(surface: EditorSurface | null) {
  if (!surface) return
  surface.focus()
  const text = selected(surface)
  if (!text) return
  await navigator.clipboard.writeText(text)
  surface.insertText('')
}

export async function copy(surface: EditorSurface | null) {
  if (!surface) return
  surface.focus()
  const text = selected(surface)
  if (text) await navigator.clipboard.writeText(text)
}

export async function paste(surface: EditorSurface | null) {
  if (!surface) return
  surface.focus()
  const text = await navigator.clipboard.readText()
  if (text) surface.insertText(text)
}
