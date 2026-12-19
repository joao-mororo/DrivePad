import { isolateHistory } from '@codemirror/commands'
import { StateField, type EditorState, type Extension } from '@codemirror/state'
import { EditorView, showTooltip, ViewPlugin, type Tooltip, type ViewUpdate } from '@codemirror/view'
import { findAssetReferences } from '@/features/assets/assetReferences'
import { escapeAlt } from '@/features/assets/insertImages'

/** An image kept by DrivePad, selected as a whole in the visual mode. Positions are in the document. */
export interface SelectedImage {
  assetId: string
  alt: string
  from: number
  to: number
  altFrom: number
  altTo: number
}

/** The reference that starts at `from`, if there is one there. */
function referenceAt(state: EditorState, from: number): SelectedImage | null {
  const line = state.doc.lineAt(from)
  const ref = findAssetReferences(line.text).find((r) => line.from + r.from === from)
  if (!ref) return null
  const at = (n: number) => line.from + n
  return { assetId: ref.assetId, alt: ref.alt, from: at(ref.from), to: at(ref.to), altFrom: at(ref.altFrom), altTo: at(ref.altTo) }
}

/** The image the selection is exactly (clicked, or selected with Shift and the arrows). */
export function selectedImage(state: EditorState): SelectedImage | null {
  const { main } = state.selection
  if (main.empty) return null
  const image = referenceAt(state, main.from)
  return image && image.to === main.to ? image : null
}

/** A click on an image selects it, so that it can be described, opened or removed (or deleted with a key). */
export function selectImageAt(view: EditorView, event: MouseEvent): boolean {
  const element = event.target instanceof Element ? event.target.closest('.md-asset') : null
  if (!element || !view.contentDOM.contains(element)) return false
  const image = referenceAt(view.state, view.posAtDOM(element))
  if (!image) return false
  event.preventDefault()
  view.focus()
  view.dispatch({ selection: { anchor: image.from, head: image.to }, userEvent: 'select.pointer' })
  return true
}

/** Changes the description only; the image stays selected. */
export function describeImage(view: EditorView, image: SelectedImage, alt: string) {
  if (view.state.readOnly) return
  // The text may have changed while the dialog was open: what is at that place now is what is changed.
  const now = referenceAt(view.state, image.from)
  if (!now || now.assetId !== image.assetId) return
  const insert = escapeAlt(alt)
  view.dispatch({
    changes: { from: now.altFrom, to: now.altTo, insert },
    selection: { anchor: now.from, head: now.to + insert.length - (now.altTo - now.altFrom) },
    userEvent: 'input',
    annotations: isolateHistory.of('full'),
  })
}

/**
 * Takes the image out of the note, with its line when it was alone on it. Only the text changes: the image stays
 * on this device and in Drive (there is no automatic cleanup), and undoing brings it back.
 */
export function removeImage(view: EditorView, image: SelectedImage) {
  if (view.state.readOnly) return
  const { doc } = view.state
  const now = referenceAt(view.state, image.from)
  if (!now || now.assetId !== image.assetId) return
  const line = doc.lineAt(now.from)
  let { from, to } = now
  if (line.text.trim() === doc.sliceString(now.from, now.to)) {
    if (line.to < doc.length) [from, to] = [line.from, line.to + 1]
    else if (line.from > 0) [from, to] = [line.from - 1, line.to]
    else [from, to] = [line.from, line.to]
  }
  // Its own undo step: a quick removal would otherwise join the change before it (typing, a new description), and
  // Ctrl+Z would bring the image back without that change.
  view.dispatch({ changes: { from, to }, selection: { anchor: from }, userEvent: 'delete', annotations: isolateHistory.of('full'), scrollIntoView: true })
}

export interface ImageActions {
  onDescribe(image: SelectedImage): void
  onOpen(image: SelectedImage): void
}

/** With an image selected: it is marked, and its actions are offered next to it. */
export function imageActions(actions: ImageActions): Extension {
  const button = (label: string, run: () => void) => {
    const el = document.createElement('button')
    el.type = 'button'
    el.textContent = label
    el.addEventListener('mousedown', (e) => e.preventDefault()) // the image stays selected
    el.addEventListener('click', run)
    return el
  }
  const read = (state: EditorState): Tooltip | null => {
    const image = selectedImage(state)
    if (!image) return null
    return {
      pos: image.from,
      create(view) {
        const dom = document.createElement('div')
        dom.className = 'md-link-tooltip md-image-actions'
        dom.setAttribute('role', 'toolbar')
        dom.setAttribute('aria-label', 'Imagem')
        if (!view.state.readOnly) dom.append(button('Descrição', () => actions.onDescribe(selectedImage(view.state) ?? image)))
        dom.append(button('Abrir', () => actions.onOpen(image)))
        if (!view.state.readOnly) dom.append(button('Remover', () => removeImage(view, selectedImage(view.state) ?? image)))
        return { dom }
      },
    }
  }
  const tooltip = StateField.define<Tooltip | null>({
    create: read,
    update(value, tr) {
      if (!tr.docChanged && !tr.selection) return value
      const next = read(tr.state)
      return value && next && !tr.docChanged && value.pos === next.pos ? value : next
    },
    provide: (field) => showTooltip.from(field),
  })
  // The image is a widget, which a mark does not wrap: its own element is marked.
  const mark = ViewPlugin.fromClass(
    class {
      constructor(view: EditorView) {
        this.mark(view)
      }
      update(update: ViewUpdate) {
        if (update.docChanged || update.selectionSet || update.viewportChanged) this.mark(update.view)
      }
      mark(view: EditorView) {
        const image = selectedImage(view.state)
        for (const el of view.contentDOM.querySelectorAll('.md-asset')) {
          let at = -1
          try {
            at = view.posAtDOM(el)
          } catch {
            // Not in the document (being redrawn).
          }
          el.classList.toggle('md-asset-selected', !!image && at === image.from)
        }
      }
    },
  )
  return [tooltip, mark]
}
