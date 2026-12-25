import { CommandPalette } from '@/components/command-palette/CommandPalette'
import { NoteEditor } from '@/components/editor/NoteEditor'
import { FolderDialogs } from '@/components/folders/FolderDialogs'
import { FolderZipDialog } from '@/components/folders/FolderZipDialog'
import { MoveDialog } from '@/components/folders/MoveDialog'
import { DatabaseNotice } from '@/components/layout/DatabaseNotice'
import { Sidebar } from '@/components/layout/Sidebar'
import { TopBar } from '@/components/layout/TopBar'
import { QuickOpenDialog } from '@/components/notes/QuickOpenDialog'
import { RenameNoteDialog } from '@/components/notes/RenameNoteDialog'
import { AppUpdatePrompt } from '@/components/pwa/AppUpdatePrompt'
import { InstallDialog } from '@/components/pwa/InstallDialog'
import { SettingsDialog } from '@/components/settings/SettingsDialog'
import { ConflictDialog } from '@/components/sync/ConflictDialog'
import { GoogleSessionPrompt } from '@/components/sync/GoogleSessionPrompt'
import { LinkNotesDialog } from '@/components/sync/LinkNotesDialog'
import { RevisionsDialog } from '@/components/sync/RevisionsDialog'
import { RemoveFileNoteDialog } from '@/components/files/RemoveFileNoteDialog'
import { useFileOpening } from '@/components/files/useFileOpening'
import { useKeyboardShortcuts } from '@/hooks/useKeyboardShortcuts'

export function AppLayout() {
  useKeyboardShortcuts()
  useFileOpening()
  // Safe areas: notch, rounded corners and home indicator on installed mobile apps (0 elsewhere).
  return (
    <div className="flex h-dvh flex-col overflow-hidden pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)]">
      <TopBar />
      <div className="flex min-h-0 flex-1">
        <Sidebar />
        <main className="flex min-w-0 flex-1">
          <NoteEditor />
        </main>
      </div>
      <CommandPalette />
      <QuickOpenDialog />
      <RenameNoteDialog />
      <FolderDialogs />
      <RemoveFileNoteDialog />
      <FolderZipDialog />
      <MoveDialog />
      <SettingsDialog />
      <ConflictDialog />
      <RevisionsDialog />
      <LinkNotesDialog />
      <InstallDialog />
      <DatabaseNotice />
      <AppUpdatePrompt />
      <GoogleSessionPrompt />
    </div>
  )
}
