import { useEffect, useState } from 'react'
import { ExternalLink } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { accountService } from '@/services/google'
import type { ActionResult, RevokeResult } from '@/services/google/accountService'
import type { BrowserSession } from '@/services/google/serverAuth'

// Only rendered with the server sign-in (VITE_DRIVEPAD_AUTH_MODE=server). The
// GIS interface is left exactly as it was.

const GOOGLE_CONNECTIONS = 'https://myaccount.google.com/connections'

/** "Desconectar este dispositivo" and "Revogar acesso em todos os dispositivos". */
export function ServerDisconnectButtons({
  disabled,
  online,
  run,
}: {
  disabled: boolean
  online: boolean
  run: (action: () => Promise<ActionResult | void>) => Promise<void>
}) {
  const [confirming, setConfirming] = useState(false)
  // A fresh dialog (no previous outcome) each time it is opened.
  const [opened, setOpened] = useState(0)
  return (
    <>
      <Button size="sm" variant="outline" disabled={disabled} onClick={() => void run(accountService.disconnectDevice)}>
        Desconectar este dispositivo
      </Button>
      <Button
        size="sm"
        variant="ghost"
        className="text-destructive"
        disabled={disabled || !online}
        onClick={() => {
          setOpened((n) => n + 1)
          setConfirming(true)
        }}
      >
        Revogar acesso…
      </Button>
      <RevokeDialog key={opened} open={confirming} onOpenChange={setConfirming} />
    </>
  )
}

function RevokeDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<RevokeResult | null>(null)

  const revoke = async () => {
    setBusy(true)
    try {
      const outcome = await accountService.revokeEverywhere()
      if (outcome.outcome === 'revoked') {
        toast.success(outcome.message)
        onOpenChange(false)
      } else {
        setResult(outcome)
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Revogar acesso em todos os dispositivos?</DialogTitle>
          <DialogDescription>
            O DrivePad perde o acesso ao seu Google Drive em todos os navegadores e aparelhos em que esta conta está conectada. Suas
            anotações continuam neste aparelho e os arquivos continuam no Drive. Para voltar a sincronizar, será preciso autorizar de novo.
          </DialogDescription>
        </DialogHeader>
        {result && (
          <p role="alert" className="text-sm text-destructive">
            {result.message}
          </p>
        )}
        <a
          href={GOOGLE_CONNECTIONS}
          target="_blank"
          rel="noreferrer"
          className="inline-flex w-fit items-center gap-1 text-xs text-primary hover:underline"
        >
          Gerenciar o acesso na sua Conta Google <ExternalLink className="size-3" />
        </a>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>
            {result ? 'Fechar' : 'Cancelar'}
          </Button>
          <Button variant="destructive" disabled={busy} onClick={() => void revoke()}>
            {busy ? 'Revogando…' : result?.outcome === 'pending' ? 'Tentar novamente' : 'Revogar acesso'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

const SESSION_STATUS: Record<Exclude<BrowserSession['status'], 'ok'>, string> = {
  invalid: 'sessão inválida',
  retired: 'sessão antiga',
  expired: 'sessão expirada',
  unavailable: 'sessão temporariamente ilegível',
}

/** The Google accounts connected to DrivePad in this browser (one cookie each). */
export function BrowserSessions({ online, revision }: { online: boolean; revision: unknown }) {
  const [list, setList] = useState<{ sessions: BrowserSession[]; max: number } | null>(null)
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [reloads, setReloads] = useState(0)

  useEffect(() => {
    if (!online) return
    let live = true
    accountService.listBrowserSessions().then(
      (next) => {
        if (!live) return
        setList(next)
        setFailed(false)
      },
      () => live && setFailed(true),
    )
    return () => {
      live = false
    }
  }, [online, revision, reloads])

  const end = async (session: BrowserSession) => {
    setBusy(session.sid)
    try {
      const result = await accountService.endBrowserSession(session.sid, session.permissionId)
      if (!result.ok) toast.error(result.message)
      setReloads((n) => n + 1)
    } finally {
      setBusy(null)
    }
  }

  if (!online || (!list && !failed)) return null
  return (
    <div className="grid gap-1.5" aria-labelledby="settings-google-sessions">
      <h4 id="settings-google-sessions" className="text-xs font-medium text-muted-foreground">
        Sessões neste navegador{list ? ` (${list.sessions.length} de ${list.max})` : ''}
      </h4>
      {failed && <p className="text-xs text-muted-foreground">Não foi possível carregar as sessões agora.</p>}
      {list?.sessions.length === 0 && <p className="text-xs text-muted-foreground">Nenhuma conta conectada neste navegador.</p>}
      {list && list.sessions.length > 0 && (
        <ul className="grid gap-1">
          {list.sessions.map((session) => (
            <li key={session.sid} className="flex items-center justify-between gap-4">
              <span className="min-w-0 truncate text-xs">
                {session.email ?? 'Conta desconhecida'}
                {session.status !== 'ok' && <span className="text-muted-foreground"> — {SESSION_STATUS[session.status]}</span>}
              </span>
              <Button size="sm" variant="ghost" className="shrink-0" disabled={busy !== null} onClick={() => void end(session)}>
                {busy === session.sid ? 'Desconectando…' : 'Desconectar'}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
