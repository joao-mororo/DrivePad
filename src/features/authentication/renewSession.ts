import { toast } from 'sonner'
import { accountService } from '@/services/google'

/** One toast for the whole session story: notice, progress and result replace each other. */
export const SESSION_TOAST = 'drivepad-google-session'

/**
 * Renews the Google connection and tells the user how it went. Call it only
 * from a click: it opens Google's window, and browsers block it otherwise.
 */
export async function renewGoogleSession(): Promise<void> {
  if (!navigator.onLine) {
    showFailure('Sem conexão com a internet.')
    return
  }
  // The popup must open within the click: start before anything else.
  const renewal = accountService.renew()
  const server = accountService.capabilities?.mode === 'server'
  toast.loading(server ? 'Renovando a conexão…' : 'Aguardando o Google…', {
    id: SESSION_TOAST,
    duration: Infinity,
    description: server ? undefined : 'Conclua na janela do Google. Você pode continuar escrevendo.',
    action: undefined,
    cancel: undefined,
  })
  const result = await renewal
  if (!result.ok) {
    showFailure(result.message)
    return
  }
  toast.success('Conexão com o Google renovada.', {
    id: SESSION_TOAST,
    duration: 4000,
    description: undefined,
    action: undefined,
    cancel: undefined,
  })
}

function showFailure(message: string) {
  const paused = accountService.getState().status !== 'connected'
  toast.error(message, {
    id: SESSION_TOAST,
    duration: 15_000,
    description: paused
      ? 'A sincronização continua pausada. Tudo está salvo neste dispositivo.'
      : 'A sincronização continua até a conexão atual expirar.',
    action: renewAction('Tentar novamente'),
    cancel: undefined,
  })
}

export function renewAction(label: string) {
  return {
    label,
    onClick: (event: { preventDefault(): void }) => {
      event.preventDefault() // keep this toast: the progress replaces it
      void renewGoogleSession()
    },
  }
}
