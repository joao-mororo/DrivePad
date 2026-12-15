import type { AccountsRepository } from '@/services/storage/accountsRepository'
import type { DriveAccount, DriveUser } from '@/types/google'
import type { WithLock } from '@/utils/lock'
import { AppFolderError, createAppFolderService, type AppFolderResult } from './appFolder'
import type { DriveApi } from './driveClient'
import type { AuthDiagnostics, NeedsAuthSource } from './authDiagnostics'
import { authLossOf, type AuthLossReason } from './driveErrors'
import { AuthCancelledError, type GoogleAuth } from './googleAuth'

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

export type ActionResult = { ok: true } | { ok: false; message: string }

/** Cross-tab notice that this browser disconnected an account (never carries tokens). */
export interface AccountChannelMessage {
  type: 'disconnected'
  accountId: string
}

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
}

/**
 * Connection lifecycle of the Google account. Framework-agnostic: React reads
 * it through `subscribe`/`getState`. Nothing here blocks local editing.
 */
export function createAccountService({ auth, drive, identify, accounts, withLock, diagnostics, channel }: Deps) {
  const folders = createAppFolderService({ drive, accounts, withLock })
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

  function authorizeAndAttach(options: { loginHint?: string; selectAccount?: boolean }): Promise<ActionResult> {
    connecting ??= doAuthorizeAndAttach(options).finally(() => {
      connecting = null
    })
    return connecting
  }

  async function doAuthorizeAndAttach(options: { loginHint?: string; selectAccount?: boolean }): Promise<ActionResult> {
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
    return authorizeAndAttach({ loginHint: account?.email })
  }

  return {
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },

    /**
     * Restores the remembered account without opening any popup (offline-safe).
     * Only applies if nothing happened meanwhile: a slow IndexedDB must never
     * overwrite a connection the user made while this was reading.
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

    /**
     * Gets a new token for the current account (user gesture), before or after
     * the old one expired. A second call while one is open joins it.
     */
    renew(): Promise<ActionResult> {
      if (connecting) return connecting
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
      await auth?.signOut()
      if (account) {
        await accounts.disconnect(account.accountId)
        // The grant is revoked for every tab: tell them, so they stop instead of failing with 401.
        channel?.post({ type: 'disconnected', accountId: account.accountId })
      }
      setState(auth ? { status: 'disconnected' } : { status: 'unconfigured' })
    },
  }
}

export type AccountService = ReturnType<typeof createAccountService>
