export type ThemePreference = 'light' | 'dark' | 'system'

export interface Preferences {
  wordWrap: boolean
  /** Editor font size in px. */
  fontSize: number
  showStatusBar: boolean
  sidebarOpen: boolean
  lastOpenedNoteId: string | null
}

export interface Settings {
  id: 'app'
  theme: ThemePreference
  preferences: Preferences
}

export const FONT_SIZE_MIN = 10
export const FONT_SIZE_MAX = 32

export const DEFAULT_SETTINGS: Settings = {
  id: 'app',
  theme: 'system',
  preferences: {
    wordWrap: true,
    fontSize: 15,
    showStatusBar: true,
    sidebarOpen: true,
    lastOpenedNoteId: null,
  },
}
