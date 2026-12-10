import { NoteEditor } from '@/components/editor/NoteEditor'
import { Sidebar } from '@/components/layout/Sidebar'
import { TopBar } from '@/components/layout/TopBar'
import { QuickOpenDialog } from '@/components/notes/QuickOpenDialog'
import { RenameNoteDialog } from '@/components/notes/RenameNoteDialog'
import { SettingsDialog } from '@/components/settings/SettingsDialog'
import { ConflictDialog } from '@/components/sync/ConflictDialog'
import { LinkNotesDialog } from '@/components/sync/LinkNotesDialog'
import { RevisionsDialog } from '@/components/sync/RevisionsDialog'
import { useKeyboardShortcuts } from '@/hooks/useKeyboardShortcuts'

export function AppLayout() {
  useKeyboardShortcuts()
  return (
    <div className="flex h-dvh flex-col overflow-hidden">
      <TopBar />
      <div className="flex min-h-0 flex-1">
        <Sidebar />
        <main className="flex min-w-0 flex-1">
          <NoteEditor />
        </main>
      </div>
      <QuickOpenDialog />
      <RenameNoteDialog />
      <SettingsDialog />
      <ConflictDialog />
      <RevisionsDialog />
      <LinkNotesDialog />
    </div>
  )
}
