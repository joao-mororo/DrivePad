import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { EditorViewProps } from '@/components/editor/SourceEditor'
import { FormatToolbar } from '@/components/editor/FormatToolbar'
import { ImageAltDialog } from '@/components/editor/ImageAltDialog'
import { LinkDialog } from '@/components/editor/LinkDialog'
import { describeImage, type SelectedImage } from '@/editor/visual/assetActions'
import { openOriginal } from '@/features/assets/insertImages'
import { toast } from 'sonner'
import { activeFormats, applyLink, isAssetImage, linkTarget, type ActiveFormats, type LinkTarget } from '@/editor/visual/format'
import { createVisualSurface, type VisualOptions, type VisualSurface } from '@/editor/visual/visualSurface'
import './visual-editor.css'

const signature = (f: ActiveFormats) => `${[...f.marks].sort()}|${f.heading}|${[...f.block]}|${f.code}`

export interface VisualEditorProps extends EditorViewProps {
  /** The toolbar is drawn here, in the same bar as the title. */
  toolbarSlot: HTMLElement | null
  /** Opens the file picker; the images come back through the editor. */
  onInsertImage?(): void
}

/** Visual mode. Loaded on demand (see NoteEditor): whoever uses the traditional mode never downloads it. */
export default function VisualEditor({ label, placeholder, readOnly, wordWrap, fontSize, onSurface, onBlur, toolbarSlot, onInsertImage }: VisualEditorProps) {
  const hostRef = useRef<HTMLDivElement>(null)
  const [surface, setSurface] = useState<VisualSurface | null>(null)
  const [formats, setFormats] = useState<ActiveFormats | null>(null)
  const [link, setLink] = useState<LinkTarget | null>(null)
  const [describing, setDescribing] = useState<SelectedImage | null>(null)

  const options: VisualOptions = { label, placeholder, readOnly, wordWrap }
  const latest = useRef({ options, onBlur })
  useLayoutEffect(() => {
    latest.current = { options, onBlur }
  })

  useLayoutEffect(() => {
    const created = createVisualSurface(hostRef.current!, latest.current.options, {
      onUpdate(view) {
        const next = activeFormats(view.state)
        // Re-renders the toolbar only when a button changes, not on every key.
        setFormats((current) => (current && signature(current) === signature(next) ? current : next))
      },
      onBlur: () => latest.current.onBlur(),
      onEditLink: setLink,
      onDescribeImage: setDescribing,
      onOpenImage({ assetId }) {
        void openOriginal(assetId).then((opened) => opened || toast.info('Esta imagem não está guardada neste dispositivo.'))
      },
    })
    setSurface(created)
    onSurface(created)
    return () => {
      onSurface(null)
      created.destroy()
    }
  }, [onSurface])

  useLayoutEffect(() => surface?.configure({ label, placeholder, readOnly, wordWrap }), [surface, label, placeholder, readOnly, wordWrap])
  useLayoutEffect(() => surface?.view.requestMeasure(), [surface, fontSize])

  const closeLink = useCallback(() => {
    setLink(null)
    requestAnimationFrame(() => surface?.focus())
  }, [surface])
  const closeDescription = useCallback(() => {
    setDescribing(null)
    requestAnimationFrame(() => surface?.focus())
  }, [surface])

  return (
    <>
      {toolbarSlot &&
        createPortal(
          <FormatToolbar
            view={surface?.view ?? null}
            formats={formats}
            disabled={readOnly}
            bar={toolbarSlot.parentElement}
            onImage={onInsertImage}
            onLink={() => {
              const target = surface && linkTarget(surface.view.state)
              if (target && !isAssetImage(target)) setLink(target)
            }}
          />,
          toolbarSlot,
        )}
      <div ref={hostRef} className="visual-editor min-h-0 flex-1 overflow-hidden bg-editor" style={{ fontSize: `${fontSize}px` }} />
      <ImageAltDialog
        alt={describing?.alt ?? null}
        onClose={closeDescription}
        onApply={(alt) => {
          if (surface && describing) describeImage(surface.view, describing, alt)
          closeDescription()
        }}
      />
      <LinkDialog
        target={link}
        onClose={closeLink}
        onApply={(text, url) => {
          if (surface && link) applyLink(surface.view, link, text, url)
          closeLink()
        }}
      />
    </>
  )
}
