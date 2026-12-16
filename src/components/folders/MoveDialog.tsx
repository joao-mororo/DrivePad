import { useMemo, useState, type FormEvent } from 'react'
import { Folder as FolderIcon, Home } from 'lucide-react'
import { useWorkspace } from '@/app/providers/WorkspaceProvider'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { displayTitle } from '@/features/notes/displayName'
import { folderMoveError, noteMoveError, ROOT_LABEL } from '@/features/folders/folderRules'
import { treeRows } from '@/features/folders/treeRows'
import type { MovableItem } from '@/features/folders/useFolderWorkspace'
import { cn } from '@/lib/utils'
import type { Folder } from '@/types/folder'
import type { Note } from '@/types/note'
import { indent } from './rowStyles'

/** "Mover para…": every place the note or folder can go, as a hierarchy. */
export function MoveDialog() {
  const { dialog, setDialog, notes, folders } = useWorkspace()
  const current = dialog?.type === 'move' ? dialog.item : null
  const [shown, setShown] = useState(current)
  if (current && current !== shown) setShown(current)
  const source = shown?.type === 'note' ? notes?.find((n) => n.id === shown.id) : shown ? folders.map.get(shown.id) : undefined

  return (
    <Dialog open={current !== null && !!source} onOpenChange={(open) => !open && setDialog(null)}>
      <DialogContent className="sm:max-w-sm">
        {shown && source && <MoveForm key={shown.id} item={shown} source={source} onDone={() => setDialog(null)} />}
      </DialogContent>
    </Dialog>
  )
}

const ROOT_VALUE = '' // radio values are strings

function MoveForm({ item, source, onDone }: { item: MovableItem; source: Note | Folder; onDone(): void }) {
  const { folders } = useWorkspace()
  const [picked, setPicked] = useState<string | undefined>(undefined)
  const { list, map } = folders

  const options = useMemo(() => {
    const errorFor = (id: string | null) => ('title' in source ? noteMoveError(source, id, map) : folderMoveError(source, id, map))
    const everything = new Set(map.keys())
    return [
      { value: ROOT_VALUE, name: ROOT_LABEL, depth: 0, error: errorFor(null) },
      ...treeRows(list, [], everything).flatMap((row) =>
        row.type === 'folder' ? [{ value: row.folder.id, name: row.folder.name, depth: row.depth + 1, error: errorFor(row.folder.id) }] : [],
      ),
    ]
  }, [source, list, map])
  // A place that stopped being valid meanwhile (another tab, a sync) cannot be confirmed.
  const valid = options.some((o) => o.value === picked && o.error === null)

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (!valid || picked === undefined) return
    onDone()
    void folders.move(item, picked === ROOT_VALUE ? null : picked)
  }

  return (
    <form onSubmit={submit} className="grid min-w-0 gap-4">
      <DialogHeader>
        <DialogTitle className="truncate pr-6 leading-tight">Mover “{'title' in source ? displayTitle(source.title) : source.name}”</DialogTitle>
        <DialogDescription>
          {item.type === 'folder' ? 'A pasta vai com tudo o que há dentro dela.' : 'Escolha a pasta de destino.'}
        </DialogDescription>
      </DialogHeader>
      <div role="radiogroup" aria-label="Destino" className="grid max-h-[min(20rem,50dvh)] min-w-0 gap-px overflow-y-auto">
        {options.map(({ value, name, depth, error }) => {
          const Icon = value === ROOT_VALUE ? Home : FolderIcon
          return (
            <label
              key={value}
              style={indent(depth, 8)}
              className={cn(
                'flex min-w-0 items-center gap-2 rounded-md py-1.5 pr-2 text-sm has-focus-visible:ring-2 has-focus-visible:ring-ring has-focus-visible:ring-inset pointer-coarse:py-2.5',
                error ? 'text-muted-foreground' : 'cursor-pointer hover:bg-accent',
                picked === value && 'bg-accent font-medium',
              )}
            >
              <input
                type="radio"
                name="destination"
                className="sr-only"
                value={value}
                disabled={error !== null}
                checked={picked === value}
                onChange={() => setPicked(value)}
              />
              <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              <span className={cn('truncate', error && 'opacity-60')}>{name}</span>
              {error && (
                <span title={error} className="ml-auto max-w-[55%] shrink-0 truncate text-xs">
                  {error}
                </span>
              )}
            </label>
          )
        })}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onDone}>
          Cancelar
        </Button>
        <Button type="submit" disabled={!valid}>
          Mover
        </Button>
      </DialogFooter>
    </form>
  )
}
