import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from 'react'
import { createPortal } from 'react-dom'
import type { EditorViewProps } from '@/components/editor/SourceEditor'
import { FormatToolbar } from '@/components/editor/FormatToolbar'
import { ImageAltDialog } from '@/components/editor/ImageAltDialog'
import { LinkDialog } from '@/components/editor/LinkDialog'
import { TableContextMenu, type TableMenuAt } from '@/components/editor/TableContextMenu'
import { useWorkspace } from '@/app/providers/WorkspaceProvider'
import { describeImage, type SelectedImage } from '@/editor/visual/assetActions'
import { openOriginal } from '@/features/assets/insertImages'
import { toast } from 'sonner'
import { activeFormats, applyLink, isAssetImage, linkTarget, type ActiveFormats, type LinkTarget } from '@/editor/visual/format'
import { createVisualSurface, type VisualOptions, type VisualSurface } from '@/editor/visual/visualSurface'
import { tableCaretAt, tableState, type TableState } from '@/editor/visual/tables'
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
  const [table, setTable] = useState<TableState | null>(null)
  const [tableMenu, setTableMenu] = useState<TableMenuAt | null>(null)
  /** A long press of a finger is for selecting text: the right-click menu is for a mouse or a pen. */
  const pointer = useRef('mouse')
  // Another note in the same editor: a menu about the last one's table goes.
  const noteId = useWorkspace().activeNote?.id
  const [menuNote, setMenuNote] = useState(noteId)
  if (menuNote !== noteId) {
    setMenuNote(noteId)
    setTableMenu(null)
  }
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
        const inTable = tableState(view.state)
        setTable((current) => (current?.header === inTable?.header && current?.columns === inTable?.columns ? current : inTable))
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

  // So does one whose text changed meanwhile (a version from elsewhere).
  useEffect(() => surface?.onTextChange(() => setTableMenu(null)), [surface])

  /** Right click on a table: its menu, at the pointer, for the cell under it. Elsewhere, the browser's own menu. */
  const openTableMenu = (event: MouseEvent) => {
    const view = surface?.view
    if (!view || readOnly || pointer.current === 'touch') return
    const pos = tableCaretAt(view, event.nativeEvent)
    if (pos === null) return
    const { main } = view.state.selection
    // A selection clicked inside stays; anywhere else, the caret goes to the cell clicked.
    if (main.empty || pos < main.from || pos > main.to) view.dispatch({ selection: { anchor: pos }, userEvent: 'select.pointer' })
    const at = tableState(view.state)
    if (!at) return
    event.preventDefault()
    setTableMenu({ x: event.clientX, y: event.clientY, table: at })
  }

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
            table={table}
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
      <div
        ref={hostRef}
        className="visual-editor min-h-0 flex-1 overflow-hidden bg-editor"
        style={{ fontSize: `${fontSize}px` }}
        onPointerDown={(e) => void (pointer.current = e.pointerType)}
        onContextMenu={openTableMenu}
      />
      <TableContextMenu view={surface?.view ?? null} at={readOnly ? null : tableMenu} onClose={() => setTableMenu(null)} />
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
