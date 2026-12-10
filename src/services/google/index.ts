import { accountsRepository } from '@/services/storage/accountsRepository'
import { createAccountService } from './accountService'
import { AuthRequiredError } from './driveErrors'
import { createDriveClient } from './driveClient'
import { createGoogleAuth, getGoogleClientId } from './googleAuth'

const clientId = getGoogleClientId()

export const googleAuth = clientId ? createGoogleAuth(clientId) : null

export const driveClient = createDriveClient({
  getAccessToken: () => (googleAuth ? googleAuth.getAccessToken() : Promise.reject(new AuthRequiredError())),
})

export const accountService = createAccountService({
  auth: googleAuth,
  drive: driveClient,
  accounts: accountsRepository,
})
