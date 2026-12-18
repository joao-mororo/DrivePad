import { db as defaultDb, type DrivePadDatabase } from '@/database/db'
import { DEFAULT_SETTINGS, RECENT_COMMANDS_MAX, RECENT_NOTES_MAX, type Preferences, type Settings, type ThemePreference, type TreeIndicator } from '@/types/settings'

/** Merges stored settings over defaults so new preferences get sane values. */
export function withDefaults(stored: Settings | undefined): Settings {
  return {
    ...DEFAULT_SETTINGS,
    ...stored,
    id: 'app',
    preferences: { ...DEFAULT_SETTINGS.preferences, ...stored?.preferences },
  }
}

/** The same object if it is already the first one. */
const withFirst = (ids: string[], id: string, max: number) => (ids[0] === id ? ids : [id, ...ids.filter((other) => other !== id)].slice(0, max))

export function createSettingsRepository(database: DrivePadDatabase) {
  async function load(): Promise<Settings> {
    return withDefaults(await database.settings.get('app'))
  }

  return {
    load,
    async setTheme(theme: ThemePreference): Promise<void> {
      await database.transaction('rw', database.settings, async () => {
        const current = await load()
        await database.settings.put({ ...current, theme })
      })
    },
    async updatePreferences(patch: Partial<Preferences>): Promise<void> {
      await database.transaction('rw', database.settings, async () => {
        const current = await load()
        await database.settings.put({
          ...current,
          preferences: { ...current.preferences, ...patch },
        })
      })
    },
    /**
     * Shows or hides the icons or the arrows of the sidebar. Returns false, and
     * changes nothing, if that would hide both: folders would look like notes.
     */
    async setTreeIndicator(indicator: TreeIndicator, shown: boolean): Promise<boolean> {
      return database.transaction('rw', database.settings, async () => {
        const current = await load()
        const preferences = { ...current.preferences, [indicator]: shown }
        if (!preferences.showTreeIcons && !preferences.showTreeArrows) return false
        await database.settings.put({ ...current, preferences })
        return true
      })
    },
    /** The note to start with next time, and the first of the recent ones. Local to this device. Writes nothing if it already is. */
    async recordOpenedNote(id: string): Promise<void> {
      await database.transaction('rw', database.settings, async () => {
        const current = await load()
        const { lastOpenedNoteId, recentNoteIds: before } = current.preferences
        const recentNoteIds = withFirst(before, id, RECENT_NOTES_MAX)
        if (lastOpenedNoteId === id && recentNoteIds === before) return
        await database.settings.put({ ...current, preferences: { ...current.preferences, lastOpenedNoteId: id, recentNoteIds } })
      })
    },
    /** A command of the palette that was carried out. Local to this device. */
    async recordRecentCommand(id: string): Promise<void> {
      await database.transaction('rw', database.settings, async () => {
        const current = await load()
        const before = current.preferences.recentCommandIds
        const recentCommandIds = withFirst(before, id, RECENT_COMMANDS_MAX)
        if (recentCommandIds === before) return
        await database.settings.put({ ...current, preferences: { ...current.preferences, recentCommandIds } })
      })
    },
    /** Reads and writes in one transaction: quick clicks on several folders do not undo each other. */
    async setFoldersExpanded(ids: readonly string[], expanded: boolean): Promise<void> {
      await database.transaction('rw', database.settings, async () => {
        const current = await load()
        const open = new Set(current.preferences.expandedFolders)
        for (const id of ids) {
          if (expanded) open.add(id)
          else open.delete(id)
        }
        await database.settings.put({ ...current, preferences: { ...current.preferences, expandedFolders: [...open] } })
      })
    },
  }
}

export const settingsRepository = createSettingsRepository(defaultDb)
