import { useLiveQuery } from 'dexie-react-hooks'
import { settingsRepository, withDefaults } from '@/services/storage/settingsRepository'
import type { Settings } from '@/types/settings'

/** Live settings (defaults until IndexedDB answers). */
export function useSettings(): { settings: Settings; loaded: boolean } {
  const stored = useLiveQuery(() => settingsRepository.load(), [])
  return { settings: stored ?? withDefaults(undefined), loaded: stored !== undefined }
}
