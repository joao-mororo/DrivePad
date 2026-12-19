import { useCallback, useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type RefObject } from 'react'
import { toast } from 'sonner'
import type { EditorHandle } from '@/app/providers/WorkspaceProvider'
import { assetImages } from '@/features/assets/assetImages'
import { IMAGE_ACCEPT, imageBlock, imagePicker, imagesToPaste, isFileDrag, storeImages, type RefusedImage } from '@/features/assets/insertImages'

/** Shown only when storing takes long enough to be noticed. */
const BUSY_DELAY_MS = 400
const BUSY_TOAST = 'image-insertion'
export const ONLY_MARKDOWN = 'Imagens só podem ser inseridas em anotações Markdown.'

function reportRefused(refused: RefusedImage[]) {
  if (refused.length === 0) return
  if (refused.length === 1) {
    const [{ name, message }] = refused
    toast.error(name ? `Não foi possível inserir “${name}”` : 'Não foi possível inserir a imagem', { description: message })
    return
  }
  const listed = refused.slice(0, 3).map((r) => `${r.name ?? 'Imagem'}: ${r.message}`)
  if (refused.length > 3) listed.push(`E mais ${refused.length - 3}.`)
  toast.error(`${refused.length} arquivos não foram inseridos`, { description: listed.join('\n') })
}

interface Options {
  editorRef: RefObject<EditorHandle | null>
  /** The note on screen takes images (Markdown). */
  markdown: boolean
  /** Editing is possible (not read-only while the app starts). */
  ready: boolean
}

/**
 * Images picked, pasted or dropped into the editor. They are stored first, and referred to in the text only then,
 * through the editor (undoable, and saved as anything typed). Storing never touches the text, and nothing is
 * inserted in a note other than the one it was meant for. Sending them to Drive is the sync of images' job.
 */
export function useImageInsertion({ editorRef, markdown, ready }: Options) {
  const input = useRef<HTMLInputElement>(null)
  const [dragging, setDragging] = useState(false)
  const latest = useRef({ markdown, ready })
  useEffect(() => {
    latest.current = { markdown, ready }
  })

  const insert = useCallback(
    async (files: File[], point?: { x: number; y: number }) => {
      const handle = editorRef.current
      const surface = handle?.surface
      if (files.length === 0 || !handle || !surface || !latest.current.ready) return
      if (!latest.current.markdown) {
        toast.info(ONLY_MARKDOWN)
        return
      }
      const document = handle.document
      const at = point ? (surface.positionAt(point.x, point.y) ?? undefined) : undefined
      const busy = setTimeout(() => toast.loading(files.length > 1 ? 'Preparando as imagens…' : 'Preparando a imagem…', { id: BUSY_TOAST }), BUSY_DELAY_MS)
      const stillHere = () => editorRef.current?.document === document
      let stored
      try {
        stored = await storeImages(files, { cancelled: () => !stillHere() })
      } finally {
        clearTimeout(busy)
        toast.dismiss(BUSY_TOAST)
      }
      reportRefused(stored.refused)
      const left = stored.assets.length + stored.cancelled
      if (left === 0) return
      const now = editorRef.current?.surface
      // Another note was opened meanwhile (or the one in use was deleted): it is not put in that one.
      if (!now || !stillHere() || stored.assets.length === 0) {
        toast.warning(left > 1 ? 'As imagens não foram inseridas' : 'A imagem não foi inserida', {
          description: 'Outra anotação foi aberta antes de terminar. Tente de novo na anotação certa.',
        })
        return
      }
      const { start, end } = at !== undefined ? { start: at, end: at } : now.getSelection()
      now.insertText(
        imageBlock(
          now.getText(),
          start,
          end,
          stored.assets.map((a) => a.id),
        ),
        at,
      )
      // Shown as "unavailable" before (the same image, its bytes gone): it is here now.
      for (const asset of stored.assets) assetImages.refresh(asset.id)
    },
    [editorRef],
  )

  const pick = useCallback(() => {
    if (!latest.current.ready) return
    if (!latest.current.markdown) return void toast.info(ONLY_MARKDOWN)
    input.current?.click()
  }, [])
  useEffect(() => imagePicker.subscribe(pick), [pick])

  const inputProps = {
    ref: input,
    type: 'file',
    accept: IMAGE_ACCEPT,
    multiple: true,
    hidden: true,
    tabIndex: -1,
    'aria-hidden': true,
    onChange(event: { currentTarget: HTMLInputElement }) {
      const files = [...(event.currentTarget.files ?? [])]
      // The same file can be picked again.
      event.currentTarget.value = ''
      void insert(files)
    },
  } as const

  /** On the element around the editor, in the capture phase: before the editor's own handling. */
  const areaProps = {
    onPasteCapture(event: ClipboardEvent<HTMLElement>) {
      const surface = editorRef.current?.surface
      if (!surface?.contains(event.target)) return
      const files = imagesToPaste(event.clipboardData)
      // Text, or nothing that is an image: the paste is the editor's, as always.
      if (files.length === 0) return
      event.preventDefault()
      event.stopPropagation()
      void insert(files)
    },
    onDragEnterCapture(event: DragEvent<HTMLElement>) {
      if (!isFileDrag(event.dataTransfer)) return
      event.preventDefault()
      setDragging(true)
    },
    onDragOverCapture(event: DragEvent<HTMLElement>) {
      if (!isFileDrag(event.dataTransfer)) return
      // Files are never left to the editor, which would put their bytes in the text.
      event.preventDefault()
      event.stopPropagation()
      event.dataTransfer.dropEffect = latest.current.markdown && latest.current.ready ? 'copy' : 'none'
      setDragging(true)
    },
    onDragLeaveCapture(event: DragEvent<HTMLElement>) {
      if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setDragging(false)
    },
    onDropCapture(event: DragEvent<HTMLElement>) {
      if (!isFileDrag(event.dataTransfer)) return
      event.preventDefault()
      event.stopPropagation()
      setDragging(false)
      void insert([...event.dataTransfer.files], { x: event.clientX, y: event.clientY })
    },
  }

  return { pick, insert, inputProps, areaProps, dragging }
}
