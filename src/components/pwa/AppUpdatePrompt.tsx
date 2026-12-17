import { useCallback, useEffect, useSyncExternalStore } from 'react'
import { toast } from 'sonner'
import { useWorkspace } from '@/app/providers/WorkspaceProvider'
import { setBeforeAuthNavigation } from '@/services/google/navigationGuard'
import { appUpdate } from '@/services/pwa/serviceWorker'
import { prepareForReload } from '@/services/pwa/updateGuard'
import { syncScheduler } from '@/services/sync'

const UPDATE_TOAST = 'drivepad-update'

/**
 * Tells the user about a new version and applies it only when asked, after
 * everything typed is stored. Shown as a toast: it never takes focus from
 * the editor and never reloads by itself.
 */
export function AppUpdatePrompt() {
  const { editorRef } = useWorkspace()
  const state = useSyncExternalStore(appUpdate.subscribe, appUpdate.getState)

  const prepare = useCallback(
    () =>
      prepareForReload({
        flush: async () => {
          await editorRef.current?.flush()
        },
        hasUnsavedChanges: () => editorRef.current?.hasUnsavedChanges() ?? false,
        isSyncing: () => syncScheduler.getState().running,
        waitForSyncChange: () =>
          new Promise<void>((resolve) => {
            const unsubscribe = syncScheduler.subscribe(() => {
              unsubscribe()
              resolve()
            })
          }),
      }),
    [editorRef],
  )

  // The server sign-in leaves the page for Google: same preparation as an update.
  useEffect(() => {
    setBeforeAuthNavigation(async () => (await prepare()).ok)
    return () => setBeforeAuthNavigation(null)
  }, [prepare])

  const apply = useCallback(async () => {
    toast.loading('Salvando e atualizando…', { id: UPDATE_TOAST, duration: Infinity })
    const result = await appUpdate.apply(prepare)
    if (!result.ok) {
      toast.error('A atualização foi adiada.', {
        id: UPDATE_TOAST,
        duration: 10_000,
        description: 'Não foi possível salvar suas alterações neste dispositivo. Elas continuam na tela.',
      })
    }
  }, [prepare])

  useEffect(() => {
    if (state.applying) return
    if (state.updatedElsewhere) {
      toast('O DrivePad foi atualizado em outra janela.', {
        id: UPDATE_TOAST,
        duration: Infinity,
        description: 'Recarregue quando quiser. Suas alterações são salvas antes.',
        action: { label: 'Recarregar', onClick: () => void apply() },
      })
    } else if (state.needRefresh) {
      toast('Nova versão do DrivePad disponível.', {
        id: UPDATE_TOAST,
        duration: Infinity,
        description: 'Suas alterações são salvas antes de atualizar.',
        action: { label: 'Atualizar', onClick: () => void apply() },
        cancel: { label: 'Depois', onClick: () => {} },
      })
    }
  }, [state.needRefresh, state.updatedElsewhere, state.applying, apply])

  useEffect(() => {
    if (state.offlineReady) toast.success('DrivePad pronto para uso offline.', { duration: 4000 })
  }, [state.offlineReady])

  return null
}
