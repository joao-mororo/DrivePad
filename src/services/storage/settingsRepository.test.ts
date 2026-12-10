import { afterEach, beforeEach, expect, it } from 'vitest'
import { DrivePadDatabase } from '@/database/db'
import { DEFAULT_SETTINGS } from '@/types/settings'
import { createSettingsRepository } from './settingsRepository'

let database: DrivePadDatabase
beforeEach(async () => {
  database = new DrivePadDatabase(`test-${crypto.randomUUID()}`)
  await database.open()
})
afterEach(() => database.delete())

it('returns defaults when nothing is stored', async () => {
  expect(await createSettingsRepository(database).load()).toEqual(DEFAULT_SETTINGS)
})

it('merges partial preference updates and keeps the theme', async () => {
  const repo = createSettingsRepository(database)
  await repo.setTheme('dark')
  await repo.updatePreferences({ fontSize: 20 })
  await repo.updatePreferences({ wordWrap: false })
  expect(await repo.load()).toEqual({
    ...DEFAULT_SETTINGS,
    theme: 'dark',
    preferences: { ...DEFAULT_SETTINGS.preferences, fontSize: 20, wordWrap: false },
  })
})

it('fills preferences added after the settings were first stored', async () => {
  await database.settings.put({ id: 'app', theme: 'light', preferences: { fontSize: 18 } } as never)
  const loaded = await createSettingsRepository(database).load()
  expect(loaded.preferences).toEqual({ ...DEFAULT_SETTINGS.preferences, fontSize: 18 })
})
