import type { AccountsRepository } from '@/services/storage/accountsRepository'
import type { DriveFile } from '@/types/google'
import { originLock, type WithLock } from '@/utils/lock'
import { isAppFolder, isReleased, UNSEEN_MS, type DriveApi } from './driveClient'
import { AuthRequiredError, DriveApiError, type DriveErrorKind } from './driveErrors'

/**
 * - `reused`: the folder ID stored for this account is still valid.
 * - `found`: an existing DrivePad folder was recovered (another device, or a reconnect).
 * - `created`: no folder existed; a new one was created.
 * - `switched`: the stored folder was an empty duplicate; the canonical one is used instead.
 */
export type AppFolderOutcome = 'reused' | 'found' | 'created' | 'switched'

export interface AppFolderResult {
  folderId: string
  outcome: AppFolderOutcome
  /**
   * Previously stored folder that no longer exists or was trashed. Reported by every call until the
   * sync engine has re-linked the notes, whoever was the first to notice.
   */
  lostFolderId: string | null
  /** Other DrivePad folders of this account that could not be cleaned up because they hold files. */
  duplicateFolderIds: string[]
}

/**
 * `unconfirmed`: Drive confirmed the creation of the folder long ago and never showed it. Whether it exists is
 * not known, so the app goes on waiting for that one: a second folder is never created on its own.
 */
export type AppFolderErrorKind = DriveErrorKind | 'no-account' | 'unconfirmed'

const MESSAGES: Record<AppFolderErrorKind, string> = {
  auth: 'A autorização do Google expirou. Conecte a conta novamente.',
  scope: 'O DrivePad não tem mais permissão de acesso ao Google Drive. Autorize novamente.',
  'storage-quota': 'O armazenamento do Google Drive está cheio. As anotações continuam salvas neste dispositivo.',
  permission: 'O Google Drive recusou o acesso à pasta DrivePad.',
  'rate-limit': 'O Google Drive está ocupado no momento. Tente novamente em instantes.',
  server: 'O Google Drive está indisponível no momento. Tente novamente em instantes.',
  network: 'Sem conexão com o Google Drive. As anotações continuam salvas neste dispositivo.',
  'not-found': 'Não foi possível encontrar a pasta DrivePad.',
  unknown: 'Não foi possível preparar a pasta DrivePad no Google Drive.',
  unconfirmed:
    'O Google Drive confirmou a criação da pasta DrivePad, mas ainda não a mostra. Para não duplicar a pasta, nenhuma outra será criada. As anotações continuam salvas neste dispositivo e serão enviadas quando ela aparecer.',
  'no-account': 'Nenhuma conta Google conectada.',
}

export class AppFolderError extends Error {
  readonly kind: AppFolderErrorKind

  constructor(kind: AppFolderErrorKind, options?: { cause?: unknown }) {
    super(MESSAGES[kind], options)
    this.name = 'AppFolderError'
    this.kind = kind
  }

  get retryable(): boolean {
    return this.kind === 'network' || this.kind === 'rate-limit' || this.kind === 'server' || this.kind === 'storage-quota' || this.kind === 'unconfirmed'
  }
}

/**
 * Deterministic choice among several DrivePad folders: the oldest one (ties
 * broken by ID). Every device applies the same rule, so devices that raced to
 * create the folder converge on the same one.
 */
export function pickCanonicalFolder(folders: readonly DriveFile[]): DriveFile {
  if (folders.length === 0) throw new Error('pickCanonicalFolder: empty list')
  return [...folders].sort(
    (a, b) => Date.parse(a.createdTime) - Date.parse(b.createdTime) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  )[0]
}

function toFolderError(error: unknown): AppFolderError {
  if (error instanceof AppFolderError) return error
  if (error instanceof AuthRequiredError) return new AppFolderError('auth', { cause: error })
  if (error instanceof DriveApiError) return new AppFolderError(error.kind, { cause: error })
  return new AppFolderError('unknown', { cause: error })
}

interface Deps {
  drive: DriveApi
  accounts: AccountsRepository
  /** Serializes ensure() per account across tabs (defaults to the Web Locks API). */
  withLock?: WithLock
  /**
   * False: never create a DrivePad folder; finding none is an error (`not-found`).
   * Used while the server sign-in is being validated, so that a token that
   * cannot see the existing folder never leads to a second one.
   */
  allowCreate?: boolean
}

/**
 * Guarantees that the connected account has exactly one DrivePad folder and
 * that its ID is stored locally, associated with that account.
 */
export function createAppFolderService({ drive, accounts, withLock = originLock, allowCreate = true }: Deps) {
  /** Nothing of the app in it. There may be files of other programs, which the app cannot see. */
  const isEmpty = async (folderId: string) => (await drive.listChildren(folderId)).every(isReleased)

  async function resolve(accountId: string): Promise<AppFolderResult> {
    const account = await accounts.get(accountId)
    if (!account) throw new AppFolderError('no-account')

    let lostFolderId = account.lostFolderId ?? null

    // 1. The stored ID is the primary reference: verify it is still a usable DrivePad folder.
    if (account.folderId) {
      const current = await drive.getFile(account.folderId)
      if (current && !current.trashed && isAppFolder(current)) {
        const others = (await drive.findAppFolders()).filter((f) => f.id !== current.id)
        const canonical = pickCanonicalFolder([current, ...others])
        if (canonical.id !== current.id && (await isEmpty(current.id))) {
          // Our folder is an empty duplicate from a creation race: converge on the canonical one.
          await accounts.setFolder(accountId, canonical.id)
          return {
            folderId: canonical.id,
            outcome: 'switched',
            lostFolderId,
            duplicateFolderIds: others.filter((f) => f.id !== canonical.id).map((f) => f.id),
          }
        }
        await accounts.setFolder(accountId, current.id)
        return { folderId: current.id, outcome: 'reused', lostFolderId, duplicateFolderIds: others.map((f) => f.id) }
      }
      // Created here and never shown yet: not finding it does not mean it is gone, however long it takes.
      const since = account.folderUnseenSince
      if (!current && since !== undefined) {
        const found = await drive.findAppFolders()
        if (found.some((f) => f.id === account.folderId)) await accounts.setFolder(accountId, account.folderId)
        else if (accounts.now() - since >= UNSEEN_MS) {
          throw new AppFolderError('unconfirmed', { cause: new Error(`Folder ${account.folderId}, created at ${new Date(since).toISOString()}, was never shown`) })
        }
        return { folderId: account.folderId, outcome: 'reused', lostFolderId, duplicateFolderIds: [] }
      }
      // Deleted, trashed or no longer accessible: look for another one or create it.
      lostFolderId = account.folderId
    }

    // 2. Recover a folder created earlier (another device, or before a disconnect).
    const existing = await drive.findAppFolders()
    if (existing.length > 0) {
      const canonical = pickCanonicalFolder(existing)
      // Reading it by ID failed and searching found it: it was never lost.
      if (canonical.id === account.folderId) lostFolderId = account.lostFolderId ?? null
      await accounts.setFolder(accountId, canonical.id, lostFolderId)
      return {
        folderId: canonical.id,
        outcome: 'found',
        lostFolderId,
        duplicateFolderIds: existing.filter((f) => f.id !== canonical.id).map((f) => f.id),
      }
    }

    if (!allowCreate) throw new AppFolderError('not-found')

    // 3. Create it, then re-check: another device may have created one at the same moment.
    const created = await drive.createAppFolder()
    // Before anything else that may fail: without its ID, the next attempt could create a second one.
    await accounts.setFolder(accountId, created.id, lostFolderId, true)
    const after = (await drive.findAppFolders()).filter((f) => f.id !== created.id)
    const canonical = pickCanonicalFolder([created, ...after])
    let duplicates = after.filter((f) => f.id !== canonical.id).map((f) => f.id)
    if (canonical.id !== created.id) {
      // We lost the race. Our folder was created a moment ago; let go of it, if still empty.
      try {
        if (await isEmpty(created.id)) await drive.releaseFolder(created.id)
        else duplicates = [...duplicates, created.id]
      } catch {
        duplicates = [...duplicates, created.id]
      }
    }
    const isNew = canonical.id === created.id
    // Shown already, as it nearly always is: from now on, not finding it means that it was lost.
    if (!isNew) await accounts.setFolder(accountId, canonical.id, lostFolderId)
    else if (await drive.getFile(created.id).catch(() => null)) await accounts.setFolder(accountId, created.id, lostFolderId)
    return {
      folderId: canonical.id,
      outcome: canonical.id === created.id ? 'created' : 'found',
      lostFolderId,
      duplicateFolderIds: duplicates,
    }
  }

  return {
    async ensure(accountId: string): Promise<AppFolderResult> {
      return withLock(`drivepad:app-folder:${accountId}`, async () => {
        try {
          return await resolve(accountId)
        } catch (error) {
          throw toFolderError(error)
        }
      })
    },
  }
}

export type AppFolderService = ReturnType<typeof createAppFolderService>
