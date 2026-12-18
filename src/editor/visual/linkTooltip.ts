import { StateField, type EditorState, type Extension } from '@codemirror/state'
import { showTooltip, type Tooltip } from '@codemirror/view'
import { isAssetImage, linkTarget, type LinkTarget } from './format'
import { openLink, safeLink } from './links'

/** With the caret on a link, shows where it goes: the address is hidden in the text, and phones have no Ctrl+click. */
export function linkTooltip(onEdit: (target: LinkTarget) => void): Extension {
  const button = (label: string, run: () => void) => {
    const el = document.createElement('button')
    el.type = 'button'
    el.textContent = label
    el.addEventListener('mousedown', (e) => e.preventDefault()) // the caret stays in the text
    el.addEventListener('click', run)
    return el
  }
  const read = (state: EditorState): Tooltip | null => {
    const { main } = state.selection
    if (!main.empty) return null
    const target = linkTarget(state)
    if (!target.existing || isAssetImage(target)) return null
    return {
      pos: target.from,
      create(view) {
        const dom = document.createElement('div')
        dom.className = 'md-link-tooltip'
        const address = document.createElement('span')
        address.textContent = target.url
        dom.append(address)
        if (safeLink(target.url)) dom.append(button('Abrir', () => openLink(target.url)))
        if (!view.state.readOnly) dom.append(button('Editar', () => onEdit(linkTarget(view.state, target.from + 1))))
        return { dom }
      },
    }
  }
  return StateField.define<Tooltip | null>({
    create: read,
    update(value, tr) {
      if (!tr.docChanged && !tr.selection) return value
      const next = read(tr.state)
      // Same link, same tooltip: it does not blink while the caret moves inside it.
      return value && next && !tr.docChanged && value.pos === next.pos ? value : next
    },
    provide: (field) => showTooltip.from(field),
  })
}
