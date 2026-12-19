export type ThemePreference = 'light' | 'dark' | 'system'

/**
 * How Markdown notes are edited: `markdown` shows the source, `visual` shows it
 * formatted in place. Only a way of looking at the text: the stored content is the same.
 */
export type EditorMode = 'markdown' | 'visual'

export interface Preferences {
  editorMode: EditorMode
  wordWrap: boolean
  /** Editor font size in px. */
  fontSize: number
  showStatusBar: boolean
  sidebarOpen: boolean
  lastOpenedNoteId: string | null
  /** Notes opened on this device, the last one first (may include deleted ones). See `RECENT_NOTES_MAX`. */
  recentNoteIds: string[]
  /** Commands carried out from the palette, the last one first. See `RECENT_COMMANDS_MAX`. */
  recentCommandIds: string[]
  /** IDs of the folders open in the sidebar. */
  expandedFolders: string[]
  /** Folder and note icons in the sidebar. At least one of these two is always on. */
  showTreeIcons: boolean
  /** Arrows of the folders in the sidebar. */
  showTreeArrows: boolean
  /** Images not on screen are downloaded on mobile data too (otherwise only on Wi-Fi). Local to this device. */
  imageDownloadsOnMobileData: boolean
}

export type TreeIndicator = 'showTreeIcons' | 'showTreeArrows'

export interface Settings {
  id: 'app'
  theme: ThemePreference
  preferences: Preferences
}

export const RECENT_NOTES_MAX = 20
export const RECENT_COMMANDS_MAX = 10

export const FONT_SIZE_MIN = 10
export const FONT_SIZE_MAX = 32

export const DEFAULT_SETTINGS: Settings = {
  id: 'app',
  theme: 'system',
  preferences: {
    editorMode: 'visual',
    wordWrap: true,
    fontSize: 15,
    showStatusBar: true,
    sidebarOpen: true,
    lastOpenedNoteId: null,
    recentNoteIds: [],
    recentCommandIds: [],
    expandedFolders: [],
    showTreeIcons: true,
    showTreeArrows: false,
    imageDownloadsOnMobileData: false,
  },
}
