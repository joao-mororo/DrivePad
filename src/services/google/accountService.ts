import type { AccountsRepository } from '@/services/storage/accountsRepository'
import type { DriveAccount, DriveUser } from '@/types/google'
import type { WithLock } from '@/utils/lock'
import { AppFolderError, createAppFolderService, type AppFolderResult } from './appFolder'
import type { DriveApi } from './driveClient'
import type { AuthDiagnostics, NeedsAuthSource } from './authDiagnostics'
import { authLossOf, AuthRequiredError, type AuthLossReason } from './driveErrors'
import { AuthCancelledError, type AuthorizeOptions, type GoogleAuth } from './googleAuth'
import type { RevokeOutcome, ServerAuth } from './serverAuth'

export type AccountState =
  /** No OAuth client configured in this build: the app is local-only. */
  | { status: 'unconfigured' }
  | { status: 'disconnected' }
  | { status: 'connecting'; account: DriveAccount | null }
  | { status: 'preparing-folder'; account: DriveAccount }
  | { status: 'connected'; account: DriveAccount; folder: AppFolderResult }
  /**
   * A connected account is known but there is no valid token (app restart,
   * expiry, rejection). `reason` is informative only (diagnostics); the UI
   * treats every reason the same way in this version.
   */
  | { status: 'needs-auth'; account: DriveAccount; reason?: AuthLossReason }
  | { status: 'error'; account: DriveAccount; message: string; retryable: boolean }

export type ActionResult =
  | { ok: true }
  /** `error`: what made a silent sign-in fail (automatic retries use it to pace themselves). */
  | { ok: false; message: string; error?: unknown }

/** Cross-tab notice that this browser disconnected an account (never carries tokens). */
export interface AccountChannelMessage {
  type: 'disconnected'
  accountId: string
  /** `device`: only this browser's session ended; `global`: the Google authorization was removed. Absent: global (GIS). */
  scope?: 'device' | 'global'
}

export type RevokeResult = { outcome: RevokeOutcome; message: string }

export interface AccountChannel {
  post(message: AccountChannelMessage): void
  subscribe(listener: (message: AccountChannelMessage) => void): void
}

/** BroadcastChannel between the tabs of this origin; null where unsupported. */
export function createBroadcastAccountChannel(name = 'drivepad:account'): AccountChannel | null {
  if (typeof BroadcastChannel === 'undefined') return null
  const channel = new BroadcastChannel(name)
  return {
    post: (message) => channel.postMessage(message),
    subscribe(listener) {
      channel.addEventListener('message', (event: MessageEvent<AccountChannelMessage>) => {
        if (event.data?.type === 'disconnected' && typeof event.data.accountId === 'string') listener(event.data)
      })
    },
  }
}

interface Deps {
  /** null when no client ID is configured. */
  auth: GoogleAuth | null
  drive: DriveApi
  /** Who a token belongs to. Used to check a renewed token before it is put in use. */
  identify: (accessToken: string) => Promise<DriveUser>
  accounts: AccountsRepository
  withLock?: WithLock
  diagnostics?: Pick<AuthDiagnostics, 'recordNeedsAuth'>
  channel?: AccountChannel | null
  /** See createAppFolderService. */
  allowFolderCreation?: boolean
}

/**
 * Connection lifecycle of the Google account. Framework-agnostic: React reads
 * it through `subscribe`/`getState`. Nothing here blocks local editing.
 */
export function createAccountService({ auth, drive, identify, accounts, withLock, diagnostics, channel, allowFolderCreation = true }: Deps) {
  const folders = createAppFolderService({ drive, accounts, withLock, allowCreate: allowFolderCreation })
  /** The server sign-in, when it is the strategy in use. */
  const server = auth?.capabilities.mode === 'server' ? (auth as ServerAuth) : null
  let state: AccountState = auth ? { status: 'disconnected' } : { status: 'unconfigured' }
  const listeners = new Set<() => void>()

  const setState = (next: AccountState) => {
    state = next
    listeners.forEach((l) => l())
  }

  function needsAuth(account: DriveAccount, reason: AuthLossReason, source: NeedsAuthSource) {
    diagnostics?.recordNeedsAuth(source, reason)
    setState({ status: 'needs-auth', account, reason })
  }

  /** The connect/reauthorize flow in progress: a second click joins it. */
  let connecting: Promise<ActionResult> | null = null

  // Another tab disconnected this account (and revoked the grant): follow it here.
  channel?.subscribe(({ accountId }) => {
    if (state.status === 'connecting' || !('account' in state) || state.account.accountId !== accountId) return
    auth?.forget()
    setState({ status: 'disconnected' })
  })

  /** After authorization: identify the account, then make sure its folder exists. */
  async function attach(): Promise<ActionResult> {
    const user = await drive.getUser()
    const account = await accounts.connect(user)
    return prepareFolder(account)
  }

  async function prepareFolder(account: DriveAccount): Promise<ActionResult> {
    setState({ status: 'preparing-folder', account })
    try {
      const folder = await folders.ensure(account.accountId)
      const refreshed = (await accounts.get(account.accountId)) ?? account
      setState({ status: 'connected', account: refreshed, folder })
      return { ok: true }
    } catch (error) {
      const folderError = error instanceof AppFolderError ? error : new AppFolderError('unknown', { cause: error })
      console.error('DrivePad folder setup failed', error)
      const lost = authLossOf(folderError)
      if (lost) needsAuth(account, lost, 'folder-setup')
      else setState({ status: 'error', account, message: folderError.message, retryable: folderError.retryable })
      return { ok: false, message: folderError.message }
    }
  }

  function authorizeAndAttach(options: AuthorizeOptions): Promise<ActionResult> {
    connecting ??= doAuthorizeAndAttach(options).finally(() => {
      connecting = null
    })
    return connecting
  }

  async function doAuthorizeAndAttach(options: AuthorizeOptions): Promise<ActionResult> {
    if (!auth) return { ok: false, message: 'A integração com o Google não está configurada.' }
    const previous = state
    setState({ status: 'connecting', account: 'account' in previous ? previous.account : null })
    try {
      await auth.authorize(options)
      return await attach()
    } catch (error) {
      setState(previous)
      if (error instanceof AuthCancelledError) return { ok: false, message: error.message }
      console.error('Google connection failed', error)
      const message = error instanceof AppFolderError ? error.message : 'Não foi possível conectar ao Google Drive.'
      return { ok: false, message }
    }
  }

  /**
   * Renews the token of the connected account while the old one still works:
   * the account stays `connected` and a running sync is not interrupted.
   */
  async function doRenew(account: DriveAccount): Promise<ActionResult> {
    try {
      await auth!.authorize({
        loginHint: account.email,
        // Sync keeps running meanwhile: another account's token must never reach it.
        verify: async (accessToken) => {
          const user = await identify(accessToken)
          if (user.permissionId !== account.accountId) {
            throw new AuthCancelledError(`A conta escolhida não é ${account.email}. A conexão atual foi mantida.`)
          }
        },
      })
    } catch (error) {
      if (error instanceof AuthCancelledError) return { ok: false, message: error.message }
      console.error('Google session renewal failed', error)
      return { ok: false, message: 'Não foi possível renovar a conexão com o Google.' }
    }
    // The old token ran out while the popup was open: reconnect, which resumes sync.
    if (state.status === 'needs-auth' && state.account.accountId === account.accountId) return prepareFolder(state.account)
    return { ok: true }
  }

  function reauthorize(): Promise<ActionResult> {
    const account = 'account' in state ? state.account : null
    // The GIS flow is called exactly as before; only the server flow uses the account ID.
    return authorizeAndAttach({ loginHint: account?.email, ...(server && account ? { accountId: account.accountId } : {}) })
  }

  /**
   * Server sign-in: gets a token for the remembered account without any
   * window. Keeps `needs-auth` (and its button) when it cannot.
   */
  function resumeSilently(): Promise<ActionResult> {
    if (!server) return Promise.resolve({ ok: false, message: 'Indisponível.' })
    if (connecting) return connecting
    if (state.status !== 'needs-auth') return Promise.resolve({ ok: true })
    const account = state.account
    connecting = (async (): Promise<ActionResult> => {
      try {
        await server.resume({ account: account.accountId })
      } catch (error) {
        const lost = authLossOf(error)
        if (lost && state.status === 'needs-auth' && state.account.accountId === account.accountId) needsAuth(account, lost, 'startup')
        return { ok: false, message: lost ? 'Autorização do Google necessária.' : 'Sem conexão com o serviço de autenticação.', error }
      }
      if (state.status === 'needs-auth' && state.account.accountId === account.accountId) return prepareFolder(state.account)
      return { ok: true }
    })().finally(() => {
      connecting = null
    })
    return connecting
  }

  /** Server sign-in, back from Google (`?drivepad_auth=connected&sid=…`). */
  function completeServerSignIn(sid: string): Promise<ActionResult> {
    if (!server) return Promise.resolve({ ok: false, message: 'A autenticação pelo servidor não está ativa.' })
    connecting ??= (async (): Promise<ActionResult> => {
      const previous = state
      setState({ status: 'connecting', account: 'account' in previous ? previous.account : null })
      try {
        const { permissionId } = await server.resume({ sid })
        const user = await drive.getUser()
        // The token must belong to the account the server confirmed.
        if (user.permissionId !== permissionId) throw new AuthRequiredError('rejected')
        const account = await accounts.connect(user)
        return await prepareFolder(account)
      } catch (error) {
        setState(previous)
        console.error('Server sign-in could not be completed', error)
        return { ok: false, message: authLossOf(error) ? 'Não foi possível confirmar a conexão com o Google.' : 'Sem conexão com o serviço de autenticação.' }
      }
    })().finally(() => {
      connecting = null
    })
    return connecting
  }

  function endLocally(account: DriveAccount, scope: 'device' | 'global') {
    return accounts.disconnect(account.accountId).then(() => {
      channel?.post({ type: 'disconnected', accountId: account.accountId, scope })
      setState({ status: 'disconnected' })
    })
  }

  const service = {
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },

    /**
     * Restores the remembered account without opening any popup (offline-safe).
     * Only applies if nothing happened meanwhile: a slow IndexedDB must never
     * overwrite a connection the user made while this was reading.
     * Server sign-in: the session cookie is tried afterwards by the resume
     * scheduler (no window, paced across tabs), not here.
     */
    async init(): Promise<void> {
      if (!auth) return
      const account = await accounts.getConnected()
      if (account && state.status === 'disconnected') needsAuth(account, 'no-token', 'startup')
    },

    /** Connect a Google account (user gesture). */
    connect: () => authorizeAndAttach({ selectAccount: true }),

    /** Re-authorize the remembered account (user gesture). Picking another account switches to it. */
    reauthorize,

    resumeSilently,
    completeServerSignIn,
    /** What the sign-in in use can do (drives which buttons the UI shows). */
    capabilities: auth?.capabilities ?? null,

    /**
     * Gets a new token for the current account (user gesture), before or after
     * the old one expired. A second call while one is open joins it.
     */
    renew(): Promise<ActionResult> {
      if (connecting) return connecting
      if (server) {
        // No window needed while the server session works; Google only when it does not.
        return (async () => {
          const account = 'account' in state ? state.account : null
          if (!account) return reauthorize()
          try {
            await server.resume({ account: account.accountId })
          } catch (error) {
            if (authLossOf(error)) return reauthorize()
            return { ok: false, message: 'Sem conexão com o serviço de autenticação.' }
          }
          if (state.status === 'needs-auth' && state.account.accountId === account.accountId) return prepareFolder(state.account)
          return { ok: true }
        })()
      }
      if (state.status !== 'connected') return reauthorize()
      connecting = doRenew(state.account).finally(() => {
        connecting = null
      })
      return connecting
    },

    /**
     * The token stopped working (expired or revoked) during background work:
     * keep the account, ask the user to authorize again. Ignored if the user
     * already moved on (another account, disconnected, reconnecting).
     */
    markNeedsAuth(accountId: string, reason: AuthLossReason = 'no-token', source: NeedsAuthSource = 'sync'): void {
      if ((state.status === 'connected' || state.status === 'error') && state.account.accountId === accountId) {
        needsAuth(state.account, reason, source)
      }
    },

    /** Retry the folder step after a transient error. */
    async retry(): Promise<ActionResult> {
      if (state.status !== 'error') return { ok: true }
      return prepareFolder(state.account)
    },

    /**
     * Disconnects this device. The DrivePad folder and its files stay in Drive,
     * and the folder ID stays stored for the account so a reconnect reuses it.
     */
    async disconnect(): Promise<void> {
      const account = 'account' in state ? state.account : await accounts.getConnected()
      // Server sign-in: "Desconectar" is only ever this device (see disconnectDevice).
      if (server) {
        await service.disconnectDevice()
        return
      }
      await auth?.signOut()
      if (account) {
        await accounts.disconnect(account.accountId)
        // The grant is revoked for every tab: tell them, so they stop instead of failing with 401.
        channel?.post({ type: 'disconnected', accountId: account.accountId })
      }
      setState(auth ? { status: 'disconnected' } : { status: 'unconfigured' })
    },

    /**
     * Server sign-in: ends the session of THIS browser. Never contacts Google,
     * so other devices keep working. Nothing changes if it fails.
     */
    async disconnectDevice(): Promise<ActionResult> {
      if (!server) return { ok: false, message: 'Indisponível neste modo.' }
      const account = 'account' in state ? state.account : await accounts.getConnected()
      if (!account) return { ok: true }
      try {
        await server.logoutDevice(account.accountId)
      } catch (error) {
        console.error('Device sign-out failed', error)
        return { ok: false, message: 'Não foi possível desconectar agora. Nada foi alterado; tente novamente.' }
      }
      await endLocally(account, 'device')
      return { ok: true }
    },

    /**
     * Server sign-in: removes DrivePad's authorization from the Google account
     * (every device). Local state changes only if Google accepted.
     */
    async revokeEverywhere(): Promise<RevokeResult> {
      if (!server) return { outcome: 'failed', message: 'Indisponível neste modo.' }
      const account = 'account' in state ? state.account : await accounts.getConnected()
      if (!account) return { outcome: 'failed', message: 'Nenhuma conta conectada.' }
      const outcome = await server.revoke(account.accountId)
      if (outcome === 'revoked') await endLocally(account, 'global')
      return { outcome, message: REVOKE_MESSAGES[outcome] }
    },

    /** Server sign-in: the sessions kept by this browser (without tokens). */
    listBrowserSessions: () => (server ? server.listSessions() : Promise.resolve({ sessions: [], max: 0 })),

    /** Server sign-in: ends one session of this browser (frees a slot). */
    async endBrowserSession(sid: string, permissionId?: string): Promise<ActionResult> {
      if (!server) return { ok: false, message: 'Indisponível neste modo.' }
      const current = 'account' in state ? state.account : null
      if (current && permissionId === current.accountId) return service.disconnectDevice()
      try {
        await server.logoutSession(sid)
        return { ok: true }
      } catch {
        return { ok: false, message: 'Não foi possível desconectar agora. Tente novamente.' }
      }
    },
  }
  return service
}

const REVOKE_MESSAGES: Record<RevokeOutcome, string> = {
  revoked: 'Acesso revogado em todos os dispositivos.',
  pending: 'A revogação não foi concluída. Nada foi alterado. Tente novamente.',
  unconfirmed:
    'O Google não reconhece mais esta autorização. Não foi possível confirmar que os outros dispositivos foram desconectados. Confira em sua Conta Google.',
  failed: 'Não foi possível revogar o acesso. Você pode removê-lo em sua Conta Google.',
}

export type AccountService = ReturnType<typeof createAccountService>
