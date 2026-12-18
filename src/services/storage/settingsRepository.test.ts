import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DrivePadDatabase } from '@/database/db'
import { DEFAULT_SETTINGS, RECENT_COMMANDS_MAX, RECENT_NOTES_MAX } from '@/types/settings'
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

describe('sidebar indicators', () => {
  const shown = async () => {
    const { showTreeIcons, showTreeArrows } = (await createSettingsRepository(database).load()).preferences
    return [showTreeIcons, showTreeArrows]
  }

  it('icons without arrows by default, also for who already had settings, which stay', async () => {
    expect(await shown()).toEqual([true, false])
    const { showTreeIcons: _, showTreeArrows: __, ...before } = { ...DEFAULT_SETTINGS.preferences, fontSize: 18, expandedFolders: ['a'] }
    await database.settings.put({ id: 'app', theme: 'dark', preferences: before } as never)
    expect(await shown()).toEqual([true, false])
    expect(await createSettingsRepository(database).load()).toMatchObject({ theme: 'dark', preferences: before })
  })

  it('every combination but none at all, whatever the order, and it survives reopening', async () => {
    const repo = createSettingsRepository(database)
    expect(await repo.setTreeIndicator('showTreeIcons', false)).toBe(false)
    expect(await shown()).toEqual([true, false])
    expect(await repo.setTreeIndicator('showTreeArrows', true)).toBe(true)
    expect(await repo.setTreeIndicator('showTreeIcons', false)).toBe(true)
    expect(await repo.setTreeIndicator('showTreeArrows', false)).toBe(false)
    expect(await shown()).toEqual([false, true])
    const { name } = database
    database.close()
    database = new DrivePadDatabase(name)
    expect(await shown()).toEqual([false, true])
  })

  it('two windows hiding one each at the same moment never hide both', async () => {
    const repo = createSettingsRepository(database)
    await repo.setTreeIndicator('showTreeArrows', true)
    const done = await Promise.all([repo.setTreeIndicator('showTreeIcons', false), repo.setTreeIndicator('showTreeArrows', false)])
    expect(done.filter(Boolean)).toHaveLength(1)
    expect(await shown()).toContain(true)
  })
})

describe('recent notes', () => {
  const recent = async () => (await createSettingsRepository(database).load()).preferences.recentNoteIds

  it('the last opened comes first, without duplicates, and the history survives a restart', async () => {
    const repo = createSettingsRepository(database)
    for (const id of ['a', 'b', 'c', 'a']) await repo.recordOpenedNote(id)
    expect(await recent()).toEqual(['a', 'c', 'b'])
    database.close()
    await database.open()
    expect(await recent()).toEqual(['a', 'c', 'b'])
  })

  it('keeps a limited number, and simultaneous openings do not undo each other', async () => {
    const repo = createSettingsRepository(database)
    await Promise.all(Array.from({ length: RECENT_NOTES_MAX + 5 }, (_, i) => repo.recordOpenedNote(`n${i}`)))
    expect(await recent()).toHaveLength(RECENT_NOTES_MAX)
    expect((await recent())[0]).toBe(`n${RECENT_NOTES_MAX + 4}`)
  })
})

it('recent commands: the last one first, once each, at most a few, and still there after a restart', async () => {
  const repo = createSettingsRepository(database)
  for (const id of ['a', 'b', 'b', 'a']) await repo.recordRecentCommand(id)
  expect((await repo.load()).preferences).toMatchObject({ recentCommandIds: ['a', 'b'], recentNoteIds: [], lastOpenedNoteId: null })
  for (let i = 0; i < RECENT_COMMANDS_MAX + 3; i++) await repo.recordRecentCommand(`c${i}`)
  database.close()
  await database.open()
  const { recentCommandIds } = (await repo.load()).preferences
  expect(recentCommandIds).toHaveLength(RECENT_COMMANDS_MAX)
  expect(recentCommandIds[0]).toBe(`c${RECENT_COMMANDS_MAX + 2}`)
})
