import { FilePlus2, FolderPlus, PanelLeftClose } from 'lucide-react'
import { useWorkspace } from '@/app/providers/WorkspaceProvider'
import { NoteTree } from '@/components/folders/NoteTree'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { shortcut } from '@/utils/platform'

export function Sidebar() {
  const { notes, createNote, setDialog, sidebarOpen, setSidebarOpen, isMobile } = useWorkspace()

  if (!sidebarOpen) return null

  return (
    <>
      {isMobile && (
        <div
          aria-hidden
          className="fixed inset-0 z-30 bg-black/30 animate-in fade-in-0"
          onClick={() => setSidebarOpen(false)}
        />
      )}
      <nav
        aria-label="Anotações"
        className={cn(
          'flex w-64 shrink-0 flex-col border-r bg-chrome',
          isMobile && 'fixed inset-y-0 left-0 z-40 w-[min(18rem,85vw)] pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] shadow-xl animate-in slide-in-from-left duration-150',
        )}
        onKeyDown={(e) => {
          if (isMobile && e.key === 'Escape') setSidebarOpen(false)
        }}
      >
        <div className="flex h-9 shrink-0 items-center gap-1 pr-1.5 pl-3">
          <h2 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">Anotações</h2>
          <span className="text-xs text-muted-foreground tabular-nums">{notes?.length ? `(${notes.length})` : ''}</span>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="icon-sm" className="ml-auto" aria-label="Nova anotação" onClick={() => void createNote()}>
                <FilePlus2 />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Nova anotação ({shortcut('Mod', 'N')})</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Nova pasta"
                onClick={() => setDialog({ type: 'folder-create', parentId: null })}
              >
                <FolderPlus />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Nova pasta</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="icon-sm" aria-label="Recolher painel" onClick={() => setSidebarOpen(false)}>
                <PanelLeftClose />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Recolher painel</TooltipContent>
          </Tooltip>
        </div>

        <NoteTree />
      </nav>
    </>
  )
}
