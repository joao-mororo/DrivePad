// @vitest-environment jsdom
import '@/test/dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Toaster } from 'sonner'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { ThemeProvider } from '@/app/providers/ThemeProvider'
import { WorkspaceProvider } from '@/app/providers/WorkspaceProvider'
import { db } from '@/database/db'
import { settingsRepository } from '@/services/storage/settingsRepository'
import { AppMenu } from './AppMenu'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
let root: Root
beforeEach(() => db.settings.clear())
afterEach(async () => {
  await act(async () => root.unmount())
  document.body.replaceChildren()
})
async function waitFor(check: () => unknown) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 10)))
  }
  throw new Error('timed out')
}
const item = (name: string) => [...document.querySelectorAll<HTMLElement>('[role=menuitemcheckbox]')].find((i) => i.textContent!.trim() === name)
const checked = () => ['Mostrar ícones', 'Mostrar setas'].map((name) => item(name)!.getAttribute('aria-checked'))
async function openView() {
  const trigger = [...document.querySelectorAll<HTMLElement>('[role=menuitem]')].find((b) => b.textContent === 'Exibir')!
  await act(async () => void trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
  await waitFor(() => item('Mostrar ícones'))
}
async function choose(name: string) {
  await openView()
  await act(async () => item(name)!.click())
  await waitFor(() => !item(name))
}

it('Exibir turns icons and arrows on and off, but never both off, and says why', async () => {
  root = createRoot(document.body.appendChild(document.createElement('div')))
  await act(async () =>
    root.render(
      <ThemeProvider>
        <WorkspaceProvider>
          <AppMenu />
          <Toaster />
        </WorkspaceProvider>
      </ThemeProvider>,
    ),
  )
  const now = async (expected: string[]) => {
    await openView()
    await waitFor(() => String(checked()) === String(expected))
    await act(async () => void document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    await waitFor(() => !item('Mostrar ícones'))
  }
  await now(['true', 'false'])
  await choose('Mostrar ícones')
  await waitFor(() => document.body.textContent!.includes('precisa mostrar ícones ou setas'))
  await now(['true', 'false'])
  await choose('Mostrar setas')
  await now(['true', 'true'])
  await choose('Mostrar ícones')
  await now(['false', 'true'])
  await choose('Mostrar setas')
  await now(['false', 'true'])
  expect((await settingsRepository.load()).preferences).toMatchObject({ showTreeIcons: false, showTreeArrows: true })
})
