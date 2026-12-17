import type { AccountsRepository } from '@/services/storage/accountsRepository'
import { isAppFolder, type DriveApi } from './driveClient'

export interface FolderProbeReport {
  permissionId: string
  storedFolderId: string | null
  /** The stored folder, as Drive shows it to this token (null: not visible). */
  storedFolder: { visible: boolean; trashed: boolean; isAppFolder: boolean } | null
  /** Every DrivePad folder this token can see (IDs only). */
  appFolderIds: string[]
  /** Files of the app this token can see in the stored folder (null: folder not visible). */
  visibleItems: number | null
  verdict: 'ok' | 'stored-folder-not-visible' | 'no-folder-visible' | 'several-folders'
}

/**
 * Read-only check for the server sign-in validation: does the token obtained
 * through the server see the DrivePad folder created earlier with the GIS
 * flow? Only reads (about, get, list); never creates, moves or changes anything.
 * Run `await drivepadFolderProbe()` in the console of the validation build.
 */
export async function probeFolder(drive: DriveApi, accounts: AccountsRepository): Promise<FolderProbeReport> {
  const user = await drive.getUser()
  const stored = (await accounts.get(user.permissionId))?.folderId ?? null
  const file = stored ? await drive.getFile(stored) : null
  const appFolderIds = (await drive.findAppFolders()).map((f) => f.id)
  const visibleItems = file && !file.trashed ? (await drive.listChildren(file.id)).length : null
  const verdict =
    appFolderIds.length === 0
      ? 'no-folder-visible'
      : stored && (!file || file.trashed)
        ? 'stored-folder-not-visible'
        : appFolderIds.length > 1
          ? 'several-folders'
          : 'ok'
  return {
    permissionId: user.permissionId,
    storedFolderId: stored,
    storedFolder: file ? { visible: true, trashed: file.trashed, isAppFolder: isAppFolder(file) } : null,
    appFolderIds,
    visibleItems,
    verdict,
  }
}

export function registerFolderProbe({ drive, accounts }: { drive: DriveApi; accounts: AccountsRepository }): void {
  if (typeof window === 'undefined') return
  ;(window as Window & { drivepadFolderProbe?: () => Promise<FolderProbeReport> }).drivepadFolderProbe = () => probeFolder(drive, accounts)
}
