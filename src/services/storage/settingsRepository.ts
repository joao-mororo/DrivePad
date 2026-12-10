import { db as defaultDb, type DrivePadDatabase } from '@/database/db'
import { DEFAULT_SETTINGS, type Preferences, type Settings, type ThemePreference } from '@/types/settings'

/** Merges stored settings over defaults so new preferences get sane values. */
export function withDefaults(stored: Settings | undefined): Settings {
  return {
    ...DEFAULT_SETTINGS,
    ...stored,
    id: 'app',
    preferences: { ...DEFAULT_SETTINGS.preferences, ...stored?.preferences },
  }
}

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
  }
}

export const settingsRepository = createSettingsRepository(defaultDb)
