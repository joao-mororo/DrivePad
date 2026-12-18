import { PanelLeftOpen, Search, Settings } from 'lucide-react'
import { useWorkspace } from '@/app/providers/WorkspaceProvider'
import { AppMenu } from '@/components/layout/AppMenu'
import { EditedIndicator } from '@/components/notes/EditedIndicator'
import { SyncIndicator } from '@/components/sync/SyncIndicator'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'

export function TopBar() {
  const { sidebarOpen, setSidebarOpen, setDialog, isMobile } = useWorkspace()
  const showToggle = isMobile || !sidebarOpen

  return (
    <header className="flex h-[calc(2.5rem+env(safe-area-inset-top))] shrink-0 items-center gap-1 border-b bg-chrome px-2 pt-[env(safe-area-inset-top)]">
      {showToggle && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button variant="ghost" size="icon-sm" aria-label="Mostrar anotações" onClick={() => setSidebarOpen(true)}>
              <PanelLeftOpen />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Mostrar anotações</TooltipContent>
        </Tooltip>
      )}
      <div className="shrink-0">
        <AppMenu />
      </div>
      {/* The state of the document. Only the time of the last edit gives way: the menus never do. */}
      <div className="ml-auto flex min-w-0 items-center *:shrink-0 sm:gap-0.5 *:data-edited:shrink">
        <SyncIndicator />
        <EditedIndicator />
        {/* Elsewhere there is the keyboard shortcut, and the File menu. */}
        {isMobile && (
          <Button variant="ghost" size="icon-sm" aria-label="Buscar e executar comandos" onClick={() => setDialog({ type: 'command-palette' })}>
            <Search />
          </Button>
        )}
        <Tooltip>
          <TooltipTrigger asChild>
            <Button variant="ghost" size="icon-sm" aria-label="Configurações" onClick={() => setDialog({ type: 'settings' })}>
              <Settings />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Configurações</TooltipContent>
        </Tooltip>
      </div>
    </header>
  )
}
