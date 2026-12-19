import { db as defaultDb, type DrivePadDatabase } from '@/database/db'
import type { DriveAccount, DriveUser } from '@/types/google'

/**
 * Local record of Google accounts. Each account keeps its own folder ID;
 * disconnecting only clears the `connected` flag, never the folder.
 */
export function createAccountsRepository(database: DrivePadDatabase, now: () => number = Date.now) {
  return {
    now,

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
          lostFolderId: existing?.lostFolderId ?? null,
          ...(existing?.folderUnseenSince !== undefined ? { folderUnseenSince: existing.folderUnseenSince } : {}),
          connected: true,
          connectedAt: timestamp,
          disconnectedAt: null,
          linkDecisionAt: existing?.linkDecisionAt ?? null,
          // Without it, a folder of images being created could be created twice.
          ...(existing?.assetsFolder ? { assetsFolder: existing.assetsFolder } : {}),
        }
        await database.driveAccounts.put(account)
        return account
      })
    },

    /** Records that the user made the first-connection link decision for this account. */
    async recordLinkDecision(accountId: string): Promise<void> {
      await database.driveAccounts.update(accountId, { linkDecisionAt: now() })
    },

    /**
     * `lostFolderId`: the folder this one replaces, if it was lost. Stays recorded until sync deals with it (`relinkAfterFolderLoss`).
     * `created`: the folder is new, and counts as not seen until it is set again without this.
     */
    async setFolder(accountId: string, folderId: string | null, lostFolderId: string | null = null, created = false): Promise<void> {
      const updated = await database.driveAccounts.update(accountId, {
        folderId,
        folderCheckedAt: folderId ? now() : null,
        folderUnseenSince: created ? now() : undefined,
        ...(lostFolderId ? { lostFolderId } : {}),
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
