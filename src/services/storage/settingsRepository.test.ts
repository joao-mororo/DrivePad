import { afterEach, beforeEach, describe, expect, it } from 'vitest'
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

describe('editing mode', () => {
  const stored = async () => (await database.settings.get('app'))?.preferences.editorMode

  it('is visual for a new user, and reading it stores nothing', async () => {
    expect((await createSettingsRepository(database).load()).preferences.editorMode).toBe('visual')
    expect(await database.settings.count()).toBe(0)
  })

  it('is visual for who used a version without this setting, and their other settings stay', async () => {
    const { editorMode: _, ...before } = { ...DEFAULT_SETTINGS.preferences, fontSize: 18, sidebarOpen: false }
    const old = { id: 'app', theme: 'dark', preferences: before }
    await database.settings.put(old as never)
    expect(await createSettingsRepository(database).load()).toEqual({ ...old, preferences: { ...before, editorMode: 'visual' } })
    expect(await database.settings.get('app')).toEqual(old)
  })

  it.each(['markdown', 'visual'] as const)('chosen as %s survives other changes, reloading and updating the app', async (editorMode) => {
    const repo = createSettingsRepository(database)
    await repo.updatePreferences({ editorMode })
    await repo.setTheme('dark')
    await repo.updatePreferences({ fontSize: 20, lastOpenedNoteId: 'x' })
    expect(await stored()).toBe(editorMode)

    // A new page (or a new version of the app) opens the same database again.
    const { name } = database
    database.close()
    database = new DrivePadDatabase(name)
    await database.open()
    expect((await createSettingsRepository(database).load()).preferences).toMatchObject({ editorMode, fontSize: 20 })
    expect(await stored()).toBe(editorMode)
  })
})
