import { useWorkspace } from '@/app/providers/WorkspaceProvider'
import { useTheme } from '@/app/providers/ThemeProvider'
import {
  Menubar,
  MenubarCheckboxItem,
  MenubarContent,
  MenubarItem,
  MenubarMenu,
  MenubarRadioGroup,
  MenubarRadioItem,
  MenubarSeparator,
  MenubarShortcut,
  MenubarSub,
  MenubarSubContent,
  MenubarSubTrigger,
  MenubarTrigger,
} from '@/components/ui/menubar'
import { useGoogleAccount } from '@/features/authentication/useGoogleAccount'
import { useSettings } from '@/features/settings/useSettings'
import { useSyncScheduler } from '@/features/sync/useSync'
import { syncScheduler } from '@/services/sync'
import { appInstall } from '@/services/pwa/install'
import { useSyncExternalStore } from 'react'
import { toast } from 'sonner'
import * as editor from '@/lib/editorCommands'
import { settingsRepository } from '@/services/storage/settingsRepository'
import { DEFAULT_SETTINGS, type ThemePreference, type TreeIndicator } from '@/types/settings'
import { setFontSize } from '@/features/settings/settingsActions'
import { shortcut } from '@/utils/platform'
import { notepadTimestamp } from '@/utils/text'
import { filePicker } from '@/components/files/useFileOpening'
import { deleteOrAsk } from '@/components/files/deleteOrAsk'
import { isFromFile, REMOVE_FROM_DRIVEPAD } from '@/features/files/fileNoteRemoval'
import { imagePicker } from '@/features/assets/insertImages'
import { formatOf } from '@/features/notes/noteRules'

async function setTreeIndicator(indicator: TreeIndicator, shown: boolean) {
  if (!(await settingsRepository.setTreeIndicator(indicator, shown))) {
    toast('A lista precisa mostrar ícones ou setas. Ative a outra opção antes de desativar esta.', { id: 'tree-indicators' })
  }
}

export function AppMenu() {
  const ws = useWorkspace()
  const { settings } = useSettings()
  const { preference, setTheme } = useTheme()
  const { editorMode, wordWrap, showStatusBar, showTreeIcons, showTreeArrows, fontSize } = settings.preferences
  const surface = () => ws.editorRef.current?.surface ?? null
  const hasNote = ws.activeNote !== null
  const { state: account } = useGoogleAccount()
  const sync = useSyncScheduler()
  const install = useSyncExternalStore(appInstall.subscribe, appInstall.getState)

  return (
    <Menubar className="h-7 border-none bg-transparent p-0 shadow-none">
      <MenubarMenu>
        <MenubarTrigger className="font-normal">Arquivo</MenubarTrigger>
        <MenubarContent>
          <MenubarItem onSelect={() => void ws.createNote()}>
            Nova anotação <MenubarShortcut>{shortcut('Mod', 'N')}</MenubarShortcut>
          </MenubarItem>
          <MenubarItem onSelect={() => ws.setDialog({ type: 'folder-create', parentId: null })}>Nova pasta…</MenubarItem>
          <MenubarItem onSelect={() => ws.setDialog({ type: 'quick-open' })}>
            Abrir… <MenubarShortcut>{shortcut('Mod', 'O')}</MenubarShortcut>
          </MenubarItem>
          <MenubarItem onSelect={() => filePicker.open()}>Abrir arquivo…</MenubarItem>
          <MenubarItem onSelect={() => ws.setDialog({ type: 'command-palette' })}>
            Paleta de comandos… <MenubarShortcut>{shortcut('Mod', 'K')}</MenubarShortcut>
          </MenubarItem>
          <MenubarItem disabled={!hasNote} onSelect={() => void ws.saveNow()}>
            Salvar <MenubarShortcut>{shortcut('Mod', 'S')}</MenubarShortcut>
          </MenubarItem>
          <MenubarItem disabled={!hasNote} onSelect={() => void ws.downloadActive()}>
            Baixar arquivo
          </MenubarItem>
          <MenubarSeparator />
          <MenubarItem
            disabled={!hasNote}
            onSelect={() => ws.activeNote && ws.setDialog({ type: 'rename', noteId: ws.activeNote.id })}
          >
            Renomear <MenubarShortcut>F2</MenubarShortcut>
          </MenubarItem>
          <MenubarItem disabled={!hasNote} onSelect={() => ws.activeNote && void ws.duplicateNote(ws.activeNote.id)}>
            Duplicar
          </MenubarItem>
          <MenubarItem
            disabled={!hasNote || ws.folders.list.length === 0}
            onSelect={() => ws.activeNote && ws.setDialog({ type: 'move', item: { type: 'note', id: ws.activeNote.id } })}
          >
            Mover para…
          </MenubarItem>
          <MenubarItem
            variant="destructive"
            disabled={!hasNote}
            onSelect={() => ws.activeNote && deleteOrAsk(ws, ws.activeNote.id)}
          >
            {isFromFile(ws.activeNote) ? `${REMOVE_FROM_DRIVEPAD}…` : 'Excluir'}
          </MenubarItem>
          <MenubarSeparator />
          {account.status === 'connected' && (
            <MenubarItem disabled={sync.running} onSelect={() => void syncScheduler.syncNow()}>
              Sincronizar agora
            </MenubarItem>
          )}
          <MenubarItem onSelect={() => ws.setDialog({ type: 'revisions' })}>Versões guardadas…</MenubarItem>
          <MenubarSeparator />
          {!install.installed && (
            <>
              <MenubarItem
                onSelect={() => {
                  // The browser's own prompt when it offers one; otherwise, instructions.
                  if (install.canPrompt) void appInstall.prompt()
                  else ws.setDialog({ type: 'install' })
                }}
              >
                Instalar o DrivePad…
              </MenubarItem>
              <MenubarSeparator />
            </>
          )}
          <MenubarItem onSelect={() => ws.setDialog({ type: 'settings' })}>
            Configurações <MenubarShortcut>{shortcut('Mod', ',')}</MenubarShortcut>
          </MenubarItem>
        </MenubarContent>
      </MenubarMenu>

      <MenubarMenu>
        <MenubarTrigger className="font-normal">Editar</MenubarTrigger>
        <MenubarContent>
          <MenubarItem onSelect={() => surface()?.undo()}>
            Desfazer <MenubarShortcut>{shortcut('Mod', 'Z')}</MenubarShortcut>
          </MenubarItem>
          <MenubarItem onSelect={() => surface()?.redo()}>
            Refazer <MenubarShortcut>{shortcut('Mod', 'Y')}</MenubarShortcut>
          </MenubarItem>
          <MenubarSeparator />
          <MenubarItem onSelect={() => void editor.cut(surface())}>
            Recortar <MenubarShortcut>{shortcut('Mod', 'X')}</MenubarShortcut>
          </MenubarItem>
          <MenubarItem onSelect={() => void editor.copy(surface())}>
            Copiar <MenubarShortcut>{shortcut('Mod', 'C')}</MenubarShortcut>
          </MenubarItem>
          <MenubarItem onSelect={() => void editor.paste(surface())}>
            Colar <MenubarShortcut>{shortcut('Mod', 'V')}</MenubarShortcut>
          </MenubarItem>
          <MenubarSeparator />
          <MenubarItem onSelect={() => ws.setFindOpen(true)}>
            Localizar <MenubarShortcut>{shortcut('Mod', 'F')}</MenubarShortcut>
          </MenubarItem>
          <MenubarSeparator />
          <MenubarItem onSelect={() => surface()?.selectAll()}>
            Selecionar tudo <MenubarShortcut>{shortcut('Mod', 'A')}</MenubarShortcut>
          </MenubarItem>
          <MenubarItem onSelect={() => surface()?.insertText(notepadTimestamp(new Date()))}>
            Hora/Data <MenubarShortcut>F5</MenubarShortcut>
          </MenubarItem>
          <MenubarItem disabled={!!ws.activeNote && formatOf(ws.activeNote) !== 'markdown'} onSelect={() => imagePicker.open()}>
            Inserir imagem…
          </MenubarItem>
        </MenubarContent>
      </MenubarMenu>

      <MenubarMenu>
        <MenubarTrigger className="font-normal">Exibir</MenubarTrigger>
        <MenubarContent>
          <MenubarCheckboxItem checked={ws.sidebarOpen} onCheckedChange={(v) => ws.setSidebarOpen(v)}>
            Painel de anotações <MenubarShortcut>{shortcut('Mod', 'B')}</MenubarShortcut>
          </MenubarCheckboxItem>
          <MenubarCheckboxItem checked={showTreeIcons} onCheckedChange={(v) => void setTreeIndicator('showTreeIcons', v)}>
            Mostrar ícones
          </MenubarCheckboxItem>
          <MenubarCheckboxItem checked={showTreeArrows} onCheckedChange={(v) => void setTreeIndicator('showTreeArrows', v)}>
            Mostrar setas
          </MenubarCheckboxItem>
          <MenubarCheckboxItem
            checked={showStatusBar}
            onCheckedChange={(v) => void settingsRepository.updatePreferences({ showStatusBar: v })}
          >
            Barra de status
          </MenubarCheckboxItem>
          <MenubarCheckboxItem
            checked={editorMode === 'visual'}
            onCheckedChange={(v) => void settingsRepository.updatePreferences({ editorMode: v ? 'visual' : 'markdown' })}
          >
            Formatação visual
          </MenubarCheckboxItem>
          <MenubarCheckboxItem
            checked={wordWrap}
            onCheckedChange={(v) => void settingsRepository.updatePreferences({ wordWrap: v })}
          >
            Quebra automática de linha
          </MenubarCheckboxItem>
          <MenubarSeparator />
          <MenubarSub>
            <MenubarSubTrigger>Zoom</MenubarSubTrigger>
            <MenubarSubContent>
              <MenubarItem onSelect={() => setFontSize(fontSize + 1)}>
                Ampliar <MenubarShortcut>{shortcut('Mod', '+')}</MenubarShortcut>
              </MenubarItem>
              <MenubarItem onSelect={() => setFontSize(fontSize - 1)}>
                Reduzir <MenubarShortcut>{shortcut('Mod', '-')}</MenubarShortcut>
              </MenubarItem>
              <MenubarItem onSelect={() => setFontSize(DEFAULT_SETTINGS.preferences.fontSize)}>
                Restaurar zoom padrão <MenubarShortcut>{shortcut('Mod', '0')}</MenubarShortcut>
              </MenubarItem>
            </MenubarSubContent>
          </MenubarSub>
          <MenubarSub>
            <MenubarSubTrigger>Tema</MenubarSubTrigger>
            <MenubarSubContent>
              <MenubarRadioGroup value={preference} onValueChange={(v) => setTheme(v as ThemePreference)}>
                <MenubarRadioItem value="light">Claro</MenubarRadioItem>
                <MenubarRadioItem value="dark">Escuro</MenubarRadioItem>
                <MenubarRadioItem value="system">Padrão do sistema</MenubarRadioItem>
              </MenubarRadioGroup>
            </MenubarSubContent>
          </MenubarSub>
        </MenubarContent>
      </MenubarMenu>
    </Menubar>
  )
}
