import { settingsRepository } from '@/services/storage/settingsRepository'
import { FONT_SIZE_MAX, FONT_SIZE_MIN } from '@/types/settings'

export function clampFontSize(size: number): number {
  return Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, Math.round(size)))
}

export function setFontSize(size: number): Promise<void> {
  return settingsRepository.updatePreferences({ fontSize: clampFontSize(size) })
}
