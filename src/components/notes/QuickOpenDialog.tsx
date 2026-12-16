import { useMemo, useState } from 'react'
import { FileText, Search } from 'lucide-react'
import { useWorkspace } from '@/app/providers/WorkspaceProvider'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { folderIdOf, folderPath, subtreeIds } from '@/features/folders/folderRules'
import { searchNotes } from '@/features/notes/searchNotes'
import { cn } from '@/lib/utils'
import { formatRelative } from '@/utils/date'

export function QuickOpenDialog() {
  const { dialog, setDialog } = useWorkspace()
  const open = dialog?.type === 'quick-open'
  return (
    <Dialog open={open} onOpenChange={(o) => !o && setDialog(null)}>
      <DialogContent showCloseButton={false} className="top-[15%] translate-y-0 gap-0 p-0 sm:max-w-lg">
        <DialogTitle className="sr-only">Abrir anotação</DialogTitle>
        <DialogDescription className="sr-only">Pesquise pelo nome ou pelo conteúdo e pressione Enter.</DialogDescription>
        {open && <QuickOpen />}
      </DialogContent>
    </Dialog>
  )
}

function QuickOpen() {
  const { notes, nameOf, activeNote, folders, openNote, setDialog } = useWorkspace()
  const { list: folderList, map: folderMap } = folders
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState(0)
  // Every note by default; only the folder of the open note (and its subfolders) if asked.
  const [onlyFolder, setOnlyFolder] = useState(false)
  const openFolderId = activeNote?.folderId ?? null
  const scope = openFolderId === null ? undefined : folderMap.get(openFolderId)
  const scopeId = onlyFolder ? openFolderId : null
  const results = useMemo(() => {
    const ids = scopeId === null ? null : new Set<string | null>(subtreeIds(folderList, scopeId))
    return searchNotes(ids ? (notes ?? []).filter((n) => ids.has(folderIdOf(n))) : (notes ?? []), query, nameOf).slice(0, 50)
  }, [notes, query, nameOf, folderList, scopeId])

  const choose = (id: string | undefined) => {
    if (!id) return
    setDialog(null)
    openNote(id)
  }

  return (
    <div
      onKeyDown={(e) => {
        if (e.key === 'ArrowDown') {
          e.preventDefault()
          setSelected((i) => Math.min(i + 1, results.length - 1))
        } else if (e.key === 'ArrowUp') {
          e.preventDefault()
          setSelected((i) => Math.max(i - 1, 0))
        } else if (e.key === 'Enter') {
          e.preventDefault()
          choose(results[selected]?.note.id)
        }
      }}
    >
      <div className="flex items-center gap-2 border-b px-3">
        <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <input
          autoFocus
          role="combobox"
          aria-expanded
          aria-controls="quick-open-results"
          aria-activedescendant={results[selected] ? `qo-${results[selected].note.id}` : undefined}
          aria-label="Pesquisar anotações"
          placeholder="Pesquisar anotações por nome ou conteúdo…"
          className="h-11 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setSelected(0)
          }}
        />
      </div>
      {scope && (
        <label className="flex min-w-0 cursor-pointer items-center gap-2 border-b px-3 py-2 text-xs text-muted-foreground">
          <input
            type="checkbox"
            className="size-3.5 shrink-0 accent-primary"
            checked={onlyFolder}
            onChange={(e) => {
              setOnlyFolder(e.target.checked)
              setSelected(0)
            }}
          />
          <span className="truncate">Só em {folderPath(folderMap, scope.id)}</span>
        </label>
      )}
      <ul id="quick-open-results" role="listbox" aria-label="Resultados" className="max-h-80 overflow-y-auto p-1.5">
        {results.length === 0 && (
          <li className="px-3 py-6 text-center text-sm text-muted-foreground">Nenhuma anotação encontrada.</li>
        )}
        {results.map(({ note, snippet }, index) => (
          <li
            key={note.id}
            id={`qo-${note.id}`}
            role="option"
            aria-selected={index === selected}
            onMouseMove={() => setSelected(index)}
            onClick={() => choose(note.id)}
            className={cn(
              'flex cursor-default items-start gap-2.5 rounded-md px-2.5 py-2',
              index === selected && 'bg-accent',
            )}
          >
            <FileText className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline gap-2">
                <span className="truncate text-sm">{nameOf(note)}</span>
                <span className="ml-auto shrink-0 text-xs text-muted-foreground">{formatRelative(note.updatedAt)}</span>
              </div>
              {folderList.length > 0 && (
                <p className="truncate text-xs text-muted-foreground">{folderPath(folderMap, folderIdOf(note))}</p>
              )}
              {snippet && <p className="truncate text-xs text-muted-foreground">{snippet}</p>}
            </div>
          </li>
        ))}
      </ul>
    </div>
  )
}
