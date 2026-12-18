import { useState, type FormEvent } from 'react'
import { useWorkspace, type WorkspaceDialog } from '@/app/providers/WorkspaceProvider'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { FOLDER_NAME_MAX_LENGTH, folderIdOf, folderPath, type FolderResult, subtreeIds } from '@/features/folders/folderRules'

type FolderDialog = Extract<WorkspaceDialog, { type: `folder-${string}` }>
const isFolderDialog = (dialog: WorkspaceDialog): dialog is FolderDialog => dialog?.type.startsWith('folder-') === true

/** Create, rename and delete. */
export function FolderDialogs() {
  const { dialog, setDialog, folders } = useWorkspace()
  const current = isFolderDialog(dialog) ? dialog : null
  // Keep showing the last one while it animates closed (state adjusted during render).
  const [shown, setShown] = useState(current)
  if (current && current !== shown) setShown(current)
  const folder = shown && shown.type !== 'folder-create' ? folders.map.get(shown.folderId) : undefined
  const close = () => setDialog(null)

  return (
    <Dialog open={current !== null && (current.type === 'folder-create' || !!folder)} onOpenChange={(open) => !open && close()}>
      <DialogContent className="sm:max-w-sm">
        {shown?.type === 'folder-create' && (
          <FolderNameForm
            title={shown.parentId === null ? 'Nova pasta' : 'Nova subpasta'}
            description={`Será criada em: ${folderPath(folders.map, shown.parentId)}`}
            initial=""
            action="Criar"
            submit={(name) => folders.create(name, shown.parentId)}
            onDone={close}
            onSuccess={shown.onCreated}
          />
        )}
        {shown?.type === 'folder-rename' && folder && (
          <FolderNameForm
            key={folder.id}
            title="Renomear pasta"
            description="As anotações e subpastas dentro dela não mudam."
            initial={folder.name}
            action="Renomear"
            submit={(name) => folders.rename(folder.id, name)}
            onDone={close}
          />
        )}
        {shown?.type === 'folder-delete' && folder && <DeleteFolder folderId={folder.id} name={folder.name} onDone={close} />}
      </DialogContent>
    </Dialog>
  )
}

function FolderNameForm(props: {
  title: string
  description: string
  initial: string
  action: string
  submit(name: string): Promise<FolderResult<unknown>>
  onDone(): void
  onSuccess?(): void
}) {
  const [value, setValue] = useState(props.initial)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    const result = await props.submit(value)
    setBusy(false)
    if (result.ok) {
      props.onSuccess?.()
      props.onDone()
    } else setError(result.error)
  }

  return (
    <form onSubmit={(e) => void submit(e)} className="grid gap-4">
      <DialogHeader>
        <DialogTitle>{props.title}</DialogTitle>
        <DialogDescription className="break-words">{props.description}</DialogDescription>
      </DialogHeader>
      <div className="grid gap-1.5">
        <Input
          autoFocus
          value={value}
          maxLength={FOLDER_NAME_MAX_LENGTH}
          placeholder="Nome da pasta"
          aria-label="Nome da pasta"
          aria-invalid={!!error || undefined}
          aria-describedby={error ? 'folder-name-error' : undefined}
          onFocus={(e) => e.currentTarget.select()}
          onChange={(e) => {
            setValue(e.target.value)
            setError(null)
          }}
        />
        {error && (
          <p id="folder-name-error" role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={props.onDone}>
          Cancelar
        </Button>
        <Button type="submit" disabled={busy}>
          {props.action}
        </Button>
      </DialogFooter>
    </form>
  )
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

function DeleteFolder({ folderId, name, onDone }: { folderId: string; name: string; onDone(): void }) {
  const { folders, notes } = useWorkspace()
  const [busy, setBusy] = useState(false)
  const ids = new Set(subtreeIds(folders.list, folderId))
  const inside = notes?.filter((n) => ids.has(folderIdOf(n) ?? '')).length ?? 0
  const subfolders = ids.size - 1
  const contents = [
    ...(inside > 0 ? [plural(inside, 'anotação', 'anotações')] : []),
    ...(subfolders > 0 ? [plural(subfolders, 'subpasta', 'subpastas')] : []),
  ].join(' e ')

  const inDrive = folders.list.some((f) => ids.has(f.id) && f.driveFolderId !== null)

  const confirm = async () => {
    setBusy(true)
    await folders.remove(folderId)
    setBusy(false)
    onDone()
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle className="break-words">Excluir a pasta “{name}”?</DialogTitle>
        <DialogDescription>
          {contents ? `Esta pasta contém ${contents}. ` : 'Esta pasta está vazia. '}
          {inside > 0
            ? 'Ao excluí-la, todas as anotações serão movidas para a raiz. Nenhum conteúdo será apagado.'
            : subfolders > 0
              ? 'Não há anotações nelas. As subpastas também serão excluídas.'
              : ''}
        </DialogDescription>
      </DialogHeader>
      {inDrive && (
        <p className="rounded-md border bg-muted/50 px-3 py-2 text-xs leading-relaxed text-muted-foreground">
          <strong className="font-medium text-foreground">No Google Drive, a pasta não será excluída.</strong> O DrivePad só enxerga os
          arquivos que ele mesmo criou e não tem como garantir que não há outros dentro dela. Ela ficará lá, sem as anotações. Se quiser
          excluí-la, confira o conteúdo no site do Drive.
        </p>
      )}
      <DialogFooter>
        <Button variant="outline" onClick={onDone}>
          Cancelar
        </Button>
        <Button variant="destructive" disabled={busy} onClick={() => void confirm()}>
          Excluir pasta
        </Button>
      </DialogFooter>
    </>
  )
}
