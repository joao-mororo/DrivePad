import type { AccountsRepository } from '@/services/storage/accountsRepository'
import type { DriveAccount } from '@/types/google'
import type { WithLock } from '@/utils/lock'
import { AppFolderError, createAppFolderService, type AppFolderResult } from './appFolder'
import type { DriveApi } from './driveClient'
import { AuthCancelledError, type GoogleAuth } from './googleAuth'

export type AccountState =
  /** No OAuth client configured in this build: the app is local-only. */
  | { status: 'unconfigured' }
  | { status: 'disconnected' }
  | { status: 'connecting'; account: DriveAccount | null }
  | { status: 'preparing-folder'; account: DriveAccount }
  | { status: 'connected'; account: DriveAccount; folder: AppFolderResult }
  /** A connected account is known but there is no valid token (app restart, expiry). */
  | { status: 'needs-auth'; account: DriveAccount }
  | { status: 'error'; account: DriveAccount; message: string; retryable: boolean }

export type ActionResult = { ok: true } | { ok: false; message: string }

interface Deps {
  /** null when no client ID is configured. */
  auth: GoogleAuth | null
  drive: DriveApi
  accounts: AccountsRepository
  withLock?: WithLock
}

/**
 * Connection lifecycle of the Google account. Framework-agnostic: React reads
 * it through `subscribe`/`getState`. Nothing here blocks local editing.
 */
export function createAccountService({ auth, drive, accounts, withLock }: Deps) {
  const folders = createAppFolderService({ drive, accounts, withLock })
  let state: AccountState = auth ? { status: 'disconnected' } : { status: 'unconfigured' }
  const listeners = new Set<() => void>()

  const setState = (next: AccountState) => {
    state = next
    listeners.forEach((l) => l())
  }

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
      if (folderError.kind === 'auth') setState({ status: 'needs-auth', account })
      else setState({ status: 'error', account, message: folderError.message, retryable: folderError.retryable })
      return { ok: false, message: folderError.message }
    }
  }

  async function authorizeAndAttach(options: { loginHint?: string; selectAccount?: boolean }): Promise<ActionResult> {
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

  return {
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },

    /** Restores the remembered account without opening any popup (offline-safe). */
    async init(): Promise<void> {
      if (!auth) return
      const account = await accounts.getConnected()
      if (account) setState({ status: 'needs-auth', account })
    },

    /** Connect a Google account (user gesture). */
    connect: () => authorizeAndAttach({ selectAccount: true }),

    /** Re-authorize the remembered account (user gesture). Picking another account switches to it. */
    reauthorize() {
      const account = 'account' in state ? state.account : null
      return authorizeAndAttach({ loginHint: account?.email })
    },

    /**
     * The token stopped working (expired or revoked) during background work:
     * keep the account, ask the user to authorize again. Ignored if the user
     * already moved on (another account, disconnected, reconnecting).
     */
    markNeedsAuth(accountId: string): void {
      if ((state.status === 'connected' || state.status === 'error') && state.account.accountId === accountId) {
        setState({ status: 'needs-auth', account: state.account })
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
      if (account) await accounts.disconnect(account.accountId)
      setState(auth ? { status: 'disconnected' } : { status: 'unconfigured' })
    },
  }
}

export type AccountService = ReturnType<typeof createAccountService>
