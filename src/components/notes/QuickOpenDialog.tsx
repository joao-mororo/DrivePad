import { useMemo, useState } from 'react'
import { FileText, Search } from 'lucide-react'
import { useWorkspace } from '@/app/providers/WorkspaceProvider'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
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
  const { notes, openNote, setDialog } = useWorkspace()
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState(0)
  const results = useMemo(() => searchNotes(notes ?? [], query).slice(0, 50), [notes, query])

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
                <span className="truncate text-sm">{note.title}</span>
                <span className="ml-auto shrink-0 text-xs text-muted-foreground">{formatRelative(note.updatedAt)}</span>
              </div>
              {snippet && <p className="truncate text-xs text-muted-foreground">{snippet}</p>}
            </div>
          </li>
        ))}
      </ul>
    </div>
  )
}
