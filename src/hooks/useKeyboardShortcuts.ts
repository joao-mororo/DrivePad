import { useEffect, useEffectEvent } from 'react'
import { useWorkspace } from '@/app/providers/WorkspaceProvider'
import { setFontSize } from '@/features/settings/settingsActions'
import { useSettings } from '@/features/settings/useSettings'
import { DEFAULT_SETTINGS } from '@/types/settings'
import { isMac } from '@/utils/platform'
import { notepadTimestamp } from '@/utils/text'

/**
 * Global Notepad-style shortcuts. Ctrl on Windows/Linux, ⌘ on macOS.
 * Undo/redo (Ctrl+Z / Ctrl+Y / ⌘⇧Z) are left to the editor, which also handles its
 * own keys first (formatting shortcuts in visual mode).
 * Ctrl+N cannot be intercepted by pages in Chrome tabs, hence Alt+N
 * (docs/ARCHITECTURE.md, R4).
 */
export function useKeyboardShortcuts() {
  const ws = useWorkspace()
  const { settings } = useSettings()
  const fontSize = settings.preferences.fontSize

  // Effect event: always sees the latest state without re-subscribing.
  const onKeyDown = useEffectEvent((e: KeyboardEvent) => {
    if (e.defaultPrevented || e.isComposing || ws.dialog !== null) return
    const mod = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey
    const key = e.key.toLowerCase()
    const run = (action: () => void) => {
      e.preventDefault()
      action()
    }

    if ((mod && !e.shiftKey && !e.altKey && key === 'n') || (e.altKey && !mod && key === 'n')) {
      return run(() => void ws.createNote())
    }
    if (mod && !e.altKey) {
      switch (key) {
        case 's':
          return run(() => void ws.saveNow())
        case 'o':
          return run(() => ws.setDialog({ type: 'quick-open' }))
        case 'f':
          return run(() => ws.setFindOpen(true))
        case 'b':
          return run(() => ws.setSidebarOpen(!ws.sidebarOpen))
        case ',':
          return run(() => ws.setDialog({ type: 'settings' }))
        case '=':
        case '+':
          return run(() => void setFontSize(fontSize + 1))
        case '-':
          return run(() => void setFontSize(fontSize - 1))
        case '0':
          return run(() => void setFontSize(DEFAULT_SETTINGS.preferences.fontSize))
      }
      return
    }
    if (e.key === 'F2' && ws.activeNote) {
      const id = ws.activeNote.id
      return run(() => ws.setDialog({ type: 'rename', noteId: id }))
    }
    if (e.key === 'F5') {
      return run(() => ws.editorRef.current?.surface?.insertText(notepadTimestamp(new Date())))
    }
  })

  useEffect(() => {
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])
}
