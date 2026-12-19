import { EditorView, WidgetType } from '@codemirror/view'
import type { AssetAddress } from '@/features/assets/assetReferences'
import { assetImages, type AssetImage, type ImageSize } from '@/features/assets/assetImages'

/** The editor may keep an element and change the widget behind it: what has to be undone belongs to the element. */
const cleanups = new WeakMap<HTMLElement, () => void>()

/** An image kept by DrivePad, where its reference is in the text. */
export class AssetImageWidget extends WidgetType {
  readonly address: AssetAddress
  readonly alt: string
  constructor(address: AssetAddress, alt: string) {
    super()
    this.address = address
    this.alt = alt
  }
  eq(other: AssetImageWidget) {
    return other.address.assetId === this.address.assetId && other.address.width === this.address.width && other.alt === this.alt
  }
  toDOM(view: EditorView) {
    const { assetId, width } = this.address
    const el = document.createElement('span')
    const draw = () => {
      const image = assetImages.get(assetId)
      // Selected (assetActions.ts) stays selected when the image finishes loading.
      const selected = el.classList.contains('md-asset-selected')
      el.className = `md-image md-asset md-asset-${image.state}${selected ? ' md-asset-selected' : ''}`
      el.replaceChildren(this.content(image, width, view))
      view.requestMeasure()
    }
    const release = assetImages.use(assetId, draw)
    cleanups.set(el, release)
    draw()
    return el
  }
  private content(image: AssetImage, width: number | null, view: EditorView): HTMLElement {
    if (image.state === 'ready') {
      const { url } = image
      const img = document.createElement('img')
      img.alt = this.alt
      img.draggable = false
      img.decoding = 'async'
      fit(img, image.size, width)
      const failed = () => assetImages.reportInvalid(this.address.assetId, url)
      img.addEventListener('error', failed)
      img.addEventListener('load', () => {
        // Some browsers "load" what they cannot read.
        if (img.naturalWidth === 0) return failed()
        // The image itself has the last word on its proportions.
        fit(img, { width: img.naturalWidth, height: img.naturalHeight }, width)
        view.requestMeasure()
      })
      img.src = url
      return img
    }
    const box = document.createElement('span')
    const about = this.alt || 'Imagem'
    if (image.state === 'loading') {
      box.className = 'md-asset-place'
      box.setAttribute('role', 'img')
      box.setAttribute('aria-label', `Carregando imagem: ${about}`)
      fit(box, image.size, width)
    } else {
      box.className = 'md-image-missing'
      box.textContent = image.state === 'invalid' ? `⚠ ${about} · imagem inválida` : `🖼 ${about} · indisponível neste dispositivo`
      box.title = image.state === 'invalid' ? 'O arquivo está neste dispositivo, mas não pode ser exibido.' : 'A imagem não está guardada neste dispositivo.'
    }
    return box
  }
  destroy(dom: HTMLElement) {
    cleanups.get(dom)?.()
    cleanups.delete(dom)
  }
  ignoreEvent() {
    return false
  }
}

/** Takes the place of the image before it is drawn, so that the text does not move. How much of it fits is up to the CSS. */
function fit(el: HTMLElement, size: ImageSize | null, width: number | null) {
  if (!size) {
    if (width) el.style.width = `${width}px`
    return
  }
  const ratio = size.width / size.height
  el.style.width = `min(${width ?? size.width}px, var(--md-image-height) * ${ratio})`
  el.style.aspectRatio = `${size.width} / ${size.height}`
}

/** Without line wrapping, a line is wider than the editor; images are not. */
export const editorWidth = EditorView.updateListener.of(({ geometryChanged, view }) => {
  if (!geometryChanged) return
  const width = `${view.scrollDOM.clientWidth}px`
  if (view.dom.style.getPropertyValue('--md-editor-width') !== width) view.dom.style.setProperty('--md-editor-width', width)
})
