import { useState } from 'react'
import { ExternalLink, LoaderCircle } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { renewGoogleSession } from '@/features/authentication/renewSession'
import { useGoogleAccount, useSessionPhase } from '@/features/authentication/useGoogleAccount'
import { useSyncScheduler } from '@/features/sync/useSync'
import { useOnlineStatus } from '@/hooks/useOnlineStatus'
import { serverAuthUnavailable } from '@/services/google'
import { syncScheduler } from '@/services/sync'
import { formatRelative } from '@/utils/date'
import type { ActionResult } from '@/services/google/accountService'
import type { DriveAccount } from '@/types/google'
import { BrowserSessions, ServerDisconnectButtons } from './ServerSessionControls'

function AccountLine({ account }: { account: DriveAccount }) {
  return (
    <div className="flex min-w-0 items-center gap-2.5">
      {account.photoUrl ? (
        <img src={account.photoUrl} alt="" referrerPolicy="no-referrer" className="size-7 shrink-0 rounded-full" />
      ) : (
        <span aria-hidden className="grid size-7 shrink-0 place-items-center rounded-full bg-accent text-xs font-medium">
          {account.displayName.slice(0, 1).toUpperCase()}
        </span>
      )}
      <div className="min-w-0">
        <p className="truncate text-sm">{account.displayName}</p>
        <p className="truncate text-xs text-muted-foreground">{account.email}</p>
      </div>
    </div>
  )
}

export function GoogleAccountSection() {
  const { state, actions } = useGoogleAccount()
  const expiring = useSessionPhase() === 'expiring'
  const online = useOnlineStatus()
  const sync = useSyncScheduler()
  const [busy, setBusy] = useState(false)

  const run = async (action: () => Promise<ActionResult | void>) => {
    setBusy(true)
    try {
      const result = await action()
      if (result && !result.ok) toast.error(result.message)
    } finally {
      setBusy(false)
    }
  }

  const working = busy || state.status === 'connecting' || state.status === 'preparing-folder'
  const server = actions.capabilities?.mode === 'server'
  // GIS: unchanged ("Desconectar" also revokes). Server sign-in: the two explicit actions.
  const disconnectButtons = (variant: 'outline' | 'ghost') =>
    server ? (
      <ServerDisconnectButtons disabled={working} online={online} run={run} />
    ) : (
      <Button size="sm" variant={variant} disabled={working} onClick={() => void run(actions.disconnect)}>
        Desconectar
      </Button>
    )

  return (
    <section className="grid gap-2" aria-labelledby="settings-google">
      <h3 id="settings-google" className="text-xs font-medium text-muted-foreground uppercase">
        Google Drive
      </h3>

      {state.status === 'unconfigured' && (
        <p className="text-sm text-muted-foreground">A integração com o Google não está configurada nesta instalação.</p>
      )}

      {state.status === 'disconnected' && (
        <div className="flex items-center justify-between gap-4">
          <p className="text-sm text-muted-foreground">
            Conecte sua conta para guardar as anotações em uma pasta <strong className="font-medium">DrivePad</strong> no seu Drive.
          </p>
          <Button size="sm" disabled={working || !online} onClick={() => void run(actions.connect)}>
            Conectar
          </Button>
        </div>
      )}

      {(state.status === 'connecting' || state.status === 'preparing-folder') && (
        <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
          <LoaderCircle className="size-4 animate-spin" />
          {state.status === 'connecting' ? 'Aguardando autorização do Google…' : 'Preparando a pasta DrivePad…'}
        </p>
      )}

      {state.status === 'connected' && (
        <>
          <div className="flex items-center justify-between gap-4">
            <AccountLine account={state.account} />
            <div className={server ? 'flex shrink flex-wrap justify-end gap-1.5' : 'flex shrink-0 gap-1.5'}>
              {expiring && (
                <Button size="sm" disabled={working || !online} onClick={() => void run(renewGoogleSession)}>
                  Renovar
                </Button>
              )}
              {disconnectButtons('outline')}
            </div>
          </div>
          <a
            href={`https://drive.google.com/drive/folders/${encodeURIComponent(state.folder.folderId)}`}
            target="_blank"
            rel="noreferrer"
            className="inline-flex w-fit items-center gap-1 text-xs text-primary hover:underline"
          >
            Abrir a pasta DrivePad no Google Drive <ExternalLink className="size-3" />
          </a>
          <div className="flex items-center justify-between gap-4">
            <p className="text-xs text-muted-foreground" role="status">
              {sync.running
                ? 'Sincronizando…'
                : sync.lastSuccessAt
                  ? `Última sincronização ${formatRelative(sync.lastSuccessAt)}.`
                  : sync.lastResult?.message ?? 'A sincronização começa em instantes.'}{' '}
              Anotações novas são sincronizadas com esta conta; as anteriores à conexão, só se você escolher.
            </p>
            <Button size="sm" variant="ghost" className="shrink-0" disabled={sync.running || !online} onClick={() => void syncScheduler.syncNow()}>
              Sincronizar agora
            </Button>
          </div>
        </>
      )}

      {state.status === 'needs-auth' && (
        <div className="flex items-center justify-between gap-4">
          <AccountLine account={state.account} />
          <div className={server ? 'flex shrink flex-wrap justify-end gap-1.5' : 'flex shrink-0 gap-1.5'}>
            <Button size="sm" disabled={working || !online} onClick={() => void run(renewGoogleSession)}>
              Reautorizar
            </Button>
            {disconnectButtons('ghost')}
          </div>
        </div>
      )}

      {state.status === 'error' && (
        <>
          <div className="flex items-center justify-between gap-4">
            <AccountLine account={state.account} />
            <div className={server ? 'flex shrink flex-wrap justify-end gap-1.5' : 'flex shrink-0 gap-1.5'}>
              {state.retryable && (
                <Button size="sm" disabled={working || !online} onClick={() => void run(actions.retry)}>
                  Tentar novamente
                </Button>
              )}
              {disconnectButtons('ghost')}
            </div>
          </div>
          <p role="alert" className="text-xs text-destructive">
            {state.message}
          </p>
        </>
      )}

      {server && state.status !== 'unconfigured' && (
        <>
          <p className="text-xs text-muted-foreground">
            Renovação automática: a conexão é renovada em segundo plano, sem abrir janelas do Google.
          </p>
          <BrowserSessions online={online} revision={state.status} />
        </>
      )}

      {serverAuthUnavailable === 'no-web-locks' && (
        <p className="text-xs text-muted-foreground">
          Este navegador não oferece o recurso necessário para a renovação automática; a conexão usa o modo anterior, com janela do Google.
        </p>
      )}

      {!online && state.status !== 'unconfigured' && state.status !== 'connected' && (
        <p className="text-xs text-muted-foreground">Sem conexão. Você pode continuar escrevendo normalmente.</p>
      )}
    </section>
  )
}
