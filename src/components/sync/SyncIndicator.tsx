import { CircleAlert, CloudCheck, CloudOff, CloudUpload, HardDrive, KeyRound, LoaderCircle, TriangleAlert, WifiOff } from 'lucide-react'
import type { ReactNode } from 'react'
import { useWorkspace, type SaveState } from '@/app/providers/WorkspaceProvider'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { renewGoogleSession } from '@/features/authentication/renewSession'
import { sessionNoticeFor } from '@/features/authentication/sessionNotice'
import { useGoogleAccount, useSessionPhase } from '@/features/authentication/useGoogleAccount'
import { useAccountSyncSummary, useSyncScheduler, type AccountSyncSummary } from '@/features/sync/useSync'
import { useOnlineStatus } from '@/hooks/useOnlineStatus'
import { cn } from '@/lib/utils'
import type { AccountState } from '@/services/google/accountService'
import type { SessionPhase } from '@/services/google/sessionMonitor'
import type { SyncSchedulerState } from '@/services/sync/syncScheduler'
import { formatRelative } from '@/utils/date'

interface Indicator {
  icon: ReactNode
  label: string
  detail: string
  tone?: 'error' | 'warning'
  /** What clicking the indicator does. */
  action?: 'conflict' | 'settings' | 'renew'
}

interface Inputs {
  saveState: SaveState
  online: boolean
  account: AccountState
  phase: SessionPhase
  sync: SyncSchedulerState
  summary: AccountSyncSummary | undefined
}

/** "2 anotações e 1 pasta" */
function waitingChanges(summary: AccountSyncSummary | undefined): { pending: number; text: string } {
  const { pending: notes = 0, pendingFolders: folders = 0 } = summary ?? {}
  const text = [
    ...(notes > 0 ? [`${notes} ${notes === 1 ? 'anotação' : 'anotações'}`] : []),
    ...(folders > 0 ? [`${folders} ${folders === 1 ? 'pasta' : 'pastas'}`] : []),
  ].join(' e ')
  return { pending: notes + folders, text }
}

/**
 * Local saving comes first (it is what protects the text); then the state of
 * the connected account. Only real states are shown: "Sincronizado" means
 * the last run finished and nothing is waiting to be sent.
 */
function describe({ saveState, online, account, phase, sync, summary }: Inputs): Indicator {
  if (saveState === 'error') {
    return {
      icon: <CircleAlert />,
      label: 'Erro ao salvar',
      detail: 'O navegador recusou a gravação. As alterações continuam na tela e serão gravadas assim que possível.',
      tone: 'error',
    }
  }
  if (saveState === 'dirty' || saveState === 'saving') {
    return { icon: <LoaderCircle className="animate-spin" />, label: 'Salvando…', detail: 'Gravando as alterações neste dispositivo.' }
  }

  if (account.status === 'connecting' && account.account) {
    return {
      icon: <LoaderCircle className="animate-spin" />,
      label: 'Aguardando o Google…',
      detail: 'Conclua na janela do Google. Tudo continua salvo neste dispositivo.',
    }
  }
  if (!('account' in account) || account.status === 'connecting') {
    return online
      ? { icon: <HardDrive />, label: 'Salvo localmente', detail: 'Tudo salvo neste dispositivo. Nenhuma conta Google conectada.' }
      : { icon: <WifiOff />, label: 'Salvo localmente', detail: 'Sem conexão. Tudo salvo neste dispositivo; você pode continuar escrevendo.' }
  }

  const conflicts = summary?.conflicts.length ?? 0
  const { pending, text: waiting } = waitingChanges(summary)
  if (conflicts > 0) {
    return {
      icon: <TriangleAlert />,
      label: conflicts === 1 ? 'Conflito detectado' : `${conflicts} conflitos`,
      detail: 'A mesma anotação mudou aqui e em outro lugar. As duas versões foram guardadas; clique para escolher.',
      tone: 'warning',
      action: 'conflict',
    }
  }
  if (account.status === 'needs-auth') {
    return {
      icon: <KeyRound />,
      label: sessionNoticeFor(account, phase) === 'paused' ? 'Sincronização pausada' : 'Reautorização necessária',
      detail: `A conexão com o Google (${account.account.email}) precisa ser renovada. ${
        pending > 0 ? `Falta enviar: ${waiting}. ` : ''
      }Tudo continua salvo neste dispositivo. Clique para renovar.`,
      tone: 'warning',
      action: 'renew',
    }
  }
  if (account.status === 'error') {
    return { icon: <CloudOff />, label: 'Erro de sincronização', detail: account.message, tone: 'error', action: 'settings' }
  }
  if (account.status === 'preparing-folder' || sync.running) {
    return { icon: <LoaderCircle className="animate-spin" />, label: 'Sincronizando…', detail: 'Trocando alterações com o Google Drive.' }
  }
  if (!online || sync.lastResult?.status === 'offline') {
    return {
      icon: <WifiOff />,
      label: pending > 0 ? 'Aguardando conexão' : 'Offline',
      detail:
        pending > 0
          ? `Para enviar quando a conexão voltar: ${waiting}. Tudo está salvo neste dispositivo.`
          : 'Sem conexão. Tudo está salvo neste dispositivo.',
    }
  }
  if (sync.lastResult && sync.lastResult.status !== 'ok') {
    return {
      icon: <CloudOff />,
      label: 'Erro de sincronização',
      detail: `${sync.lastResult.message ?? 'Não foi possível sincronizar.'} Tudo continua salvo neste dispositivo.`,
      tone: 'error',
      action: 'settings',
    }
  }
  if (sessionNoticeFor(account, phase) === 'expiring') {
    return {
      icon: <KeyRound />,
      label: 'Conexão expira em breve',
      detail: 'A sincronização ainda funciona, mas vai parar em poucos minutos. Clique para renovar a conexão com o Google.',
      tone: 'warning',
      action: 'renew',
    }
  }
  if (pending > 0 || sync.lastSuccessAt === null) {
    return {
      icon: <CloudUpload />,
      label: 'Aguardando sincronização',
      detail: pending > 0 ? `Aguardando envio ao Google Drive: ${waiting}.` : 'A sincronização começa em instantes.',
    }
  }
  return {
    icon: <CloudCheck />,
    label: 'Sincronizado',
    detail: `Tudo sincronizado com o Google Drive de ${account.account.email} (${formatRelative(sync.lastSuccessAt)}).`,
  }
}

export function SyncIndicator() {
  const { saveState, setDialog } = useWorkspace()
  const online = useOnlineStatus()
  const { state: account } = useGoogleAccount()
  const phase = useSessionPhase()
  const sync = useSyncScheduler()
  const summary = useAccountSyncSummary('account' in account && account.account ? account.account.accountId : null)
  const indicator = describe({ saveState, online, account, phase, sync, summary })

  const className = cn(
    'flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-3.5',
    indicator.tone === 'error' && 'text-destructive',
    indicator.tone === 'warning' && 'text-amber-700 dark:text-amber-400',
    indicator.action && 'hover:bg-accent',
  )
  const content = (
    <>
      {indicator.icon}
      <span className="hidden sm:inline">{indicator.label}</span>
      <span className="sr-only sm:hidden">{indicator.label}</span>
    </>
  )

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {indicator.action ? (
          <button
            type="button"
            className={className}
            onClick={() => {
              if (indicator.action === 'renew') void renewGoogleSession()
              else setDialog(indicator.action === 'conflict' ? { type: 'conflict' } : { type: 'settings' })
            }}
          >
            {content}
          </button>
        ) : (
          <span role="status" tabIndex={0} className={className}>
            {content}
          </span>
        )}
      </TooltipTrigger>
      <TooltipContent className="max-w-64">{indicator.detail}</TooltipContent>
    </Tooltip>
  )
}
