import { createContext, useContext, useEffect, useMemo, type ReactNode } from 'react'
import { useMediaQuery } from '@/hooks/useMediaQuery'
import { useSettings } from '@/features/settings/useSettings'
import { settingsRepository } from '@/services/storage/settingsRepository'
import type { ThemePreference } from '@/types/settings'

/** Mirrors the theme to localStorage so index.html can apply it before first paint. */
export const THEME_STORAGE_KEY = 'drivepad-theme'

interface ThemeContextValue {
  preference: ThemePreference
  resolved: 'light' | 'dark'
  setTheme: (theme: ThemePreference) => void
}

const ThemeContext = createContext<ThemeContextValue | null>(null)

export function ThemeProvider({ children }: { children: ReactNode }) {
  const { settings, loaded } = useSettings()
  const prefersDark = useMediaQuery('(prefers-color-scheme: dark)')
  const stored = (localStorage.getItem(THEME_STORAGE_KEY) as ThemePreference | null) ?? 'system'
  const preference = loaded ? settings.theme : stored
  const resolved = preference === 'system' ? (prefersDark ? 'dark' : 'light') : preference

  useEffect(() => {
    document.documentElement.classList.toggle('dark', resolved === 'dark')
    const meta = document.querySelector('meta[name="theme-color"]')
    meta?.setAttribute('content', resolved === 'dark' ? '#202020' : '#f3f3f3')
  }, [resolved])

  useEffect(() => {
    if (loaded) localStorage.setItem(THEME_STORAGE_KEY, preference)
  }, [loaded, preference])

  const value = useMemo<ThemeContextValue>(
    () => ({ preference, resolved, setTheme: (t) => void settingsRepository.setTheme(t) }),
    [preference, resolved],
  )
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
}

// eslint-disable-next-line react-refresh/only-export-components
export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext)
  if (!ctx) throw new Error('useTheme must be used inside ThemeProvider')
  return ctx
}
