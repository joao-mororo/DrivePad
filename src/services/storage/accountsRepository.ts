import { db as defaultDb, type DrivePadDatabase } from '@/database/db'
import type { DriveAccount, DriveUser } from '@/types/google'

/**
 * Local record of Google accounts. Each account keeps its own folder ID;
 * disconnecting only clears the `connected` flag, never the folder.
 */
export function createAccountsRepository(database: DrivePadDatabase, now: () => number = Date.now) {
  return {
    get: (accountId: string) => database.driveAccounts.get(accountId),

    async getConnected(): Promise<DriveAccount | undefined> {
      return database.driveAccounts.filter((a) => a.connected).first()
    },

    /** Marks `user` as the connected account (and every other account as disconnected). */
    async connect(user: DriveUser): Promise<DriveAccount> {
      return database.transaction('rw', database.driveAccounts, async () => {
        const timestamp = now()
        await database.driveAccounts
          .filter((a) => a.connected && a.accountId !== user.permissionId)
          .modify({ connected: false, disconnectedAt: timestamp })
        const existing = await database.driveAccounts.get(user.permissionId)
        const account: DriveAccount = {
          accountId: user.permissionId,
          email: user.emailAddress,
          displayName: user.displayName,
          photoUrl: user.photoLink ?? null,
          folderId: existing?.folderId ?? null,
          folderCheckedAt: existing?.folderCheckedAt ?? null,
          connected: true,
          connectedAt: timestamp,
          disconnectedAt: null,
          linkDecisionAt: existing?.linkDecisionAt ?? null,
        }
        await database.driveAccounts.put(account)
        return account
      })
    },

    /** Records that the user made the first-connection link decision for this account. */
    async recordLinkDecision(accountId: string): Promise<void> {
      await database.driveAccounts.update(accountId, { linkDecisionAt: now() })
    },

    async setFolder(accountId: string, folderId: string | null): Promise<void> {
      const updated = await database.driveAccounts.update(accountId, {
        folderId,
        folderCheckedAt: folderId ? now() : null,
      })
      if (!updated) throw new Error(`Conta desconhecida: ${accountId}`)
    },

    async disconnect(accountId: string): Promise<void> {
      await database.driveAccounts.update(accountId, { connected: false, disconnectedAt: now() })
    },
  }
}

export type AccountsRepository = ReturnType<typeof createAccountsRepository>

export const accountsRepository = createAccountsRepository(defaultDb)
