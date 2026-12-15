import { useEffect, useRef } from 'react'
import { toast } from 'sonner'
import { renewAction, SESSION_TOAST } from '@/features/authentication/renewSession'
import { sessionNoticeFor, type SessionNotice } from '@/features/authentication/sessionNotice'
import { useGoogleAccount, useSessionPhase } from '@/features/authentication/useGoogleAccount'

/**
 * Tells the user, once, that the Google connection is about to expire or has
 * expired. A toast: it never takes focus from the editor nor opens a popup.
 */
export function GoogleSessionPrompt() {
  const { state } = useGoogleAccount()
  const notice = sessionNoticeFor(state, useSessionPhase())
  const shown = useRef<SessionNotice | null>(null)

  useEffect(() => {
    // An authorization is in progress: its own progress and result are on screen.
    if (state.status === 'connecting' || state.status === 'preparing-folder') return
    if (notice === shown.current) return
    shown.current = notice
    if (notice === 'expiring') {
      toast('A conexão com o Google expira em breve.', {
        id: SESSION_TOAST,
        duration: Infinity,
        description: 'Renove para a sincronização não parar.',
        action: renewAction('Renovar agora'),
        cancel: { label: 'Depois', onClick: () => {} },
      })
    } else if (notice === 'paused') {
      toast.warning('Sincronização pausada.', {
        id: SESSION_TOAST,
        duration: Infinity,
        description: 'Renove a conexão com o Google para continuar. Tudo está salvo neste dispositivo.',
        action: renewAction('Renovar'),
        cancel: { label: 'Depois', onClick: () => {} },
      })
    } else if (state.status === 'disconnected') {
      toast.dismiss(SESSION_TOAST)
    }
  }, [notice, state.status])

  return null
}
