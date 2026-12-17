import { toast } from 'sonner'
import { accountService } from '@/services/google'
import { SESSION_TOAST } from './renewSession'

/** How the server sign-in ended, as told by /api/auth/callback (`/?drivepad_auth=…`). */
export type AuthRedirect = { result: 'connected'; sid: string } | { result: 'cancelled' } | { result: 'error'; code: string }

const MESSAGES: Record<string, string> = {
  session_limit:
    'Este navegador já tem 5 contas Google conectadas ao DrivePad. Desconecte uma delas em Configurações › Google Drive › Sessões neste navegador para conectar outra.',
  no_refresh: 'O Google não concedeu o acesso contínuo. Tente conectar novamente.',
  scope: 'O acesso ao Google Drive não foi autorizado.',
  identity: 'Não foi possível confirmar a identidade da conta Google.',
  identity_conflict: 'Não foi possível confirmar a identidade da conta Google.',
  state: 'A autorização expirou ou já foi usada. Tente novamente.',
  exchange: 'O Google não concluiu a autorização. Tente novamente.',
  denied: 'O Google não concluiu a autorização. Tente novamente.',
  unavailable: 'O serviço de autenticação está indisponível no momento. Tente novamente em instantes.',
}

/**
 * Reads and removes the sign-in result from the address (so a reload or a
 * shared link never repeats it). Returns null when there is none.
 */
export function takeAuthRedirect(location: Location = window.location, history: History = window.history): AuthRedirect | null {
  const url = new URL(location.href)
  const result = url.searchParams.get('drivepad_auth')
  if (!result) return null
  const sid = url.searchParams.get('sid')
  const code = url.searchParams.get('code')
  for (const key of ['drivepad_auth', 'sid', 'code']) url.searchParams.delete(key)
  history.replaceState(history.state, '', `${url.pathname}${url.search}${url.hash}`)
  if (result === 'connected' && sid && /^[A-Za-z0-9_-]{1,64}$/.test(sid)) return { result, sid }
  if (result === 'cancelled') return { result }
  return { result: 'error', code: code && code in MESSAGES ? code : 'denied' }
}

export async function completeAuthRedirect(redirect: AuthRedirect): Promise<void> {
  if (redirect.result === 'cancelled') {
    toast.info('A conexão com o Google foi cancelada.', { id: SESSION_TOAST })
    return
  }
  if (redirect.result === 'error') {
    toast.error(MESSAGES[redirect.code], { id: SESSION_TOAST, duration: 15_000 })
    return
  }
  toast.loading('Concluindo a conexão com o Google…', { id: SESSION_TOAST, duration: Infinity })
  const result = await accountService.completeServerSignIn(redirect.sid)
  if (result.ok) toast.success('Conta Google conectada.', { id: SESSION_TOAST, duration: 4000 })
  else toast.error(result.message, { id: SESSION_TOAST, duration: 15_000 })
}
