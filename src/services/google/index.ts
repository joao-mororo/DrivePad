import { accountsRepository } from '@/services/storage/accountsRepository'
import { createAccountService, createBroadcastAccountChannel } from './accountService'
import { createBrowserAuthDiagnostics } from './authDiagnostics'
import { AuthRequiredError } from './driveErrors'
import { createDriveClient } from './driveClient'
import { createGoogleAuth, getGoogleClientId } from './googleAuth'

const clientId = getGoogleClientId()

/** Temporary: records why the Google token is lost (see authDiagnostics.ts). */
export const authDiagnostics = createBrowserAuthDiagnostics()

export const googleAuth = clientId ? createGoogleAuth(clientId, { diagnostics: authDiagnostics }) : null

export const driveClient = createDriveClient({
  getAccessToken: () => (googleAuth ? googleAuth.getAccessToken() : Promise.reject(new AuthRequiredError())),
  onTokenRejected: (token, kind, info) =>
    googleAuth ? googleAuth.reportRejected(token, kind, info) : { stale: false, cause: kind === 'scope' ? 'scope' : 'rejected' },
})

export const accountService = createAccountService({
  auth: googleAuth,
  drive: driveClient,
  accounts: accountsRepository,
  diagnostics: authDiagnostics,
  channel: createBroadcastAccountChannel(),
})
