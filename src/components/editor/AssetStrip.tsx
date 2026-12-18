import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ImageOff, TriangleAlert } from 'lucide-react'
import type { EditorSurface } from '@/editor/surface'
import { assetImages } from '@/features/assets/assetImages'
import { findAssetReferences } from '@/features/assets/assetReferences'
import { cn } from '@/lib/utils'
import type { Note } from '@/types/note'

const REFRESH_DELAY_MS = 200

interface Item {
  /** The image and which of its appearances this is: typing around it does not draw it again. */
  key: string
  assetId: string
  nth: number
  alt: string
  line: number
}

function readItems(text: string): Item[] {
  const count = new Map<string, number>()
  let line = 1
  let at = 0
  return findAssetReferences(text).map(({ assetId, alt, from }) => {
    for (let next = text.indexOf('\n', at); next !== -1 && next < from; next = text.indexOf('\n', at)) {
      line++
      at = next + 1
    }
    const nth = count.get(assetId) ?? 0
    count.set(assetId, nth + 1)
    return { key: `${assetId}/${nth}`, assetId, nth, alt, line }
  })
}

const same = (a: Item[], b: Item[]) => a.length === b.length && a.every((x, i) => x.key === b[i].key && x.alt === b[i].alt && x.line === b[i].line)

/**
 * The images of the note, below its source, in the traditional mode: one per
 * reference, in the order of the text. Only reads the text; a click takes the
 * caret to the reference. Mount it with the note's ID as key.
 */
export function AssetStrip({ surface, note }: { surface: EditorSurface; note: Note | null | undefined }) {
  const [items, setItems] = useState<Item[]>([])
  const [list, setList] = useState<HTMLElement | null>(null)

  // `note` is here because text that comes from elsewhere (sync, another tab) is not reported by the editor.
  useEffect(() => {
    const read = () => {
      const next = readItems(surface.getText())
      setItems((current) => (same(current, next) ? current : next))
    }
    let timer = setTimeout(read)
    const unsubscribe = surface.onTextChange(() => {
      clearTimeout(timer)
      timer = setTimeout(read, REFRESH_DELAY_MS)
    })
    return () => {
      clearTimeout(timer)
      unsubscribe()
    }
  }, [surface, note])

  const goTo = useCallback(
    ({ assetId, nth }: Item) => {
      // As the text is now, which may be newer than the strip.
      const found = findAssetReferences(surface.getText()).filter((r) => r.assetId === assetId)
      const target = found[nth] ?? found.at(-1)
      if (!target) return
      surface.revealRange(target.from, target.from)
      surface.focus()
    },
    [surface],
  )

  if (items.length === 0) return null
  return (
    <ul ref={setList} aria-label="Imagens da anotação" className="flex shrink-0 gap-1 overflow-x-auto border-t bg-editor px-3 py-1.5 md:px-5">
      {items.map((item) => (
        <li key={item.key} className="shrink-0">
          <Thumbnail item={item} list={list} onOpen={goTo} />
        </li>
      ))}
    </ul>
  )
}

const STATE_LABEL = { loading: 'carregando', ready: '', unavailable: 'indisponível neste dispositivo', invalid: 'imagem inválida' }

function Thumbnail({ item, list, onOpen }: { item: Item; list: HTMLElement | null; onOpen(item: Item): void }) {
  const { assetId, alt, line } = item
  const button = useRef<HTMLButtonElement>(null)
  const [near, setNear] = useState(() => typeof IntersectionObserver === 'undefined')
  // Only what can be seen is read and decoded, however many there are.
  useEffect(() => {
    if (!list || !button.current || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver((entries) => setNear(entries.at(-1)!.isIntersecting), { root: list, rootMargin: '0px 200px' })
    observer.observe(button.current)
    return () => observer.disconnect()
  }, [list])

  const subscribe = useCallback((listener: () => void) => (near ? assetImages.use(assetId, listener) : () => {}), [assetId, near])
  const image = useSyncExternalStore(subscribe, () => assetImages.get(assetId))
  const state = STATE_LABEL[image.state]
  const name = alt.trim() || 'Imagem'

  return (
    <button
      ref={button}
      type="button"
      className="flex w-20 flex-col gap-0.5 rounded-sm p-1 text-[11px] leading-tight text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      title={`${name}\nLinha ${line}${state && `\n${state[0].toUpperCase()}${state.slice(1)}`}`}
      aria-label={`Ir para ${name}, linha ${line}${state && ` (${state})`}`}
      onClick={() => onOpen(item)}
    >
      <span data-state={image.state} className={cn('flex h-11 w-full items-center justify-center overflow-hidden rounded-sm', image.state !== 'ready' && 'bg-muted')}>
        {near && image.state === 'ready' && (
          <img
            src={image.url}
            alt=""
            draggable={false}
            decoding="async"
            className="max-h-full max-w-full object-contain"
            onError={() => assetImages.reportInvalid(assetId, image.url)}
            onLoad={(e) => e.currentTarget.naturalWidth === 0 && assetImages.reportInvalid(assetId, image.url)}
          />
        )}
        {image.state === 'unavailable' && <ImageOff className="size-4" />}
        {image.state === 'invalid' && <TriangleAlert className="size-4" />}
      </span>
      <span className="w-full truncate text-center">
        {line} · {name}
      </span>
    </button>
  )
}
