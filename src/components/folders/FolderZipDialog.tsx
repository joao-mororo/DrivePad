import { useEffect, useRef, useState, type RefObject } from 'react'
import { toast } from 'sonner'
import { useWorkspace, type EditorHandle } from '@/app/providers/WorkspaceProvider'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { MISSING_REPORT, packFolderZip, planFolderZip, type ZipPlan, type ZipSources } from '@/features/export/folderZip'
import { assetsRepository } from '@/services/storage/assetsRepository'
import { foldersRepository } from '@/services/storage/foldersRepository'
import { notesRepository } from '@/services/storage/notesRepository'

/**
 * "Baixar como ZIP" of a folder: reads it, says what is missing (if anything), packs it showing how far it got,
 * and hands the file to the browser. Closing the dialog (Cancel, Esc) stops it: nothing is downloaded then.
 * Nothing in DrivePad changes, and the open note and the tree stay as they were.
 */

const SOURCES: ZipSources = { folders: foldersRepository, notes: notesRepository, assets: assetsRepository }
/** Kept until the browser surely has the file (some take it only after the click returns). */
const URL_LIFETIME_MS = 60_000
const SHOWN_MISSING = 6

type Step =
  | { step: 'reading' }
  | { step: 'missing'; plan: ZipPlan }
  | { step: 'packing'; done: number; total: number }
  | { step: 'failed'; message: string }

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

function downloadBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), URL_LIFETIME_MS)
}

async function pack(plan: ZipPlan, withMissingReport: boolean, signal: AbortSignal, show: (step: Step) => void, done: () => void) {
  show({ step: 'packing', done: 0, total: 1 })
  const blob = await packFolderZip(plan, { signal, withMissingReport, onProgress: (p) => !signal.aborted && show({ step: 'packing', ...p }) })
  if (signal.aborted) return
  downloadBlob(blob, plan.fileName)
  toast(`"${plan.fileName}" foi gerado.`, {
    description: `${plural(plan.notes, 'anotação', 'anotações')} e ${plural(plan.images, 'imagem', 'imagens')}${withMissingReport ? `, sem ${plural(plan.missing.length, 'imagem ausente', 'imagens ausentes')}` : ''}.`,
  })
  done()
}

function failure(error: unknown, signal: AbortSignal, show: (step: Step) => void) {
  if (signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) return
  console.error('Could not make the ZIP', error)
  show({ step: 'failed', message: 'Não foi possível gerar o ZIP. Nada foi baixado.' })
}

function FolderZipExport({ folderId, editorRef, onClose }: { folderId: string; editorRef: RefObject<EditorHandle | null>; onClose(): void }) {
  const [state, setState] = useState<Step>({ step: 'reading' })
  const controller = useRef<AbortController | null>(null)
  const close = useRef(onClose)
  useEffect(() => {
    close.current = onClose
  })

  useEffect(() => {
    const run = new AbortController()
    controller.current = run
    void (async () => {
      try {
        await editorRef.current?.flush() // what was just typed in the open note goes too
        const plan = await planFolderZip(folderId, SOURCES)
        if (run.signal.aborted) return
        if (!plan) setState({ step: 'failed', message: 'Esta pasta não existe mais.' })
        else if (plan.missing.length > 0) setState({ step: 'missing', plan })
        else await pack(plan, false, run.signal, setState, () => close.current())
      } catch (error) {
        failure(error, run.signal, setState)
      }
    })()
    return () => run.abort()
  }, [folderId, editorRef])

  const packAnyway = (plan: ZipPlan) => {
    const run = controller.current!
    pack(plan, true, run.signal, setState, () => close.current()).catch((error: unknown) => failure(error, run.signal, setState))
  }

  if (state.step === 'missing') {
    const { plan } = state
    const shown = plan.missing.slice(0, SHOWN_MISSING)
    return (
      <>
        <DialogHeader>
          <DialogTitle>Algumas imagens não estão neste dispositivo</DialogTitle>
          <DialogDescription>
            {plural(plan.missing.length, 'imagem usada', 'imagens usadas')} em “{plan.folderName}” não {plan.missing.length === 1 ? 'pôde' : 'puderam'} ser
            {plan.missing.length === 1 ? ' lida' : ' lidas'} aqui, por isso o ZIP ainda não foi gerado. Elas podem ainda não ter sido trazidas do Google Drive.
          </DialogDescription>
        </DialogHeader>
        <ul className="grid gap-1 rounded-md border bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
          {shown.map((m, i) => (
            <li key={i} className="break-words">
              <span className="text-foreground">{m.note}</span>: {m.alt ? `“${m.alt}”` : 'imagem sem descrição'}
              {m.reason === 'damaged' && ' (danificada)'}
            </li>
          ))}
          {plan.missing.length > shown.length && <li>e mais {plan.missing.length - shown.length}.</li>}
        </ul>
        <p className="text-sm text-muted-foreground">Se baixar sem elas, o ZIP terá um arquivo “{MISSING_REPORT}” com esta lista.</p>
        <DialogFooter>
          <Button type="button" variant="outline" autoFocus onClick={onClose}>
            Cancelar
          </Button>
          <Button type="button" onClick={() => packAnyway(plan)}>
            Baixar sem elas
          </Button>
        </DialogFooter>
      </>
    )
  }

  if (state.step === 'failed') {
    return (
      <>
        <DialogHeader>
          <DialogTitle>Baixar como ZIP</DialogTitle>
          <DialogDescription>{state.message}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type="button" autoFocus onClick={onClose}>
            Fechar
          </Button>
        </DialogFooter>
      </>
    )
  }

  const percent = state.step === 'packing' && state.total > 0 ? Math.round((state.done / state.total) * 100) : 0
  return (
    <>
      <DialogHeader>
        <DialogTitle>Baixando como ZIP</DialogTitle>
        <DialogDescription role="status">
          {state.step === 'reading' ? 'Lendo a pasta…' : `Preparando ${state.done} de ${plural(state.total, 'arquivo', 'arquivos')}…`}
        </DialogDescription>
      </DialogHeader>
      <div role="progressbar" aria-label="Progresso" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} className="h-1.5 overflow-hidden rounded-full bg-muted">
        <div className="h-full bg-primary transition-[width]" style={{ width: `${percent}%` }} />
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" autoFocus onClick={onClose}>
          Cancelar
        </Button>
      </DialogFooter>
    </>
  )
}

export function FolderZipDialog() {
  const { dialog, setDialog, editorRef } = useWorkspace()
  const current = dialog?.type === 'zip-download' ? dialog : null
  const close = () => setDialog(null)
  return (
    <Dialog open={current !== null} onOpenChange={(open) => !open && close()}>
      {/* A click beside it does not stop a long export by accident; Esc and Cancel do. */}
      <DialogContent className="sm:max-w-md" onInteractOutside={(e) => e.preventDefault()}>
        {current && <FolderZipExport folderId={current.folderId} editorRef={editorRef} onClose={close} />}
      </DialogContent>
    </Dialog>
  )
}
