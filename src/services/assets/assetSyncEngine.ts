import { IMAGE_MAX_BYTES } from '@/features/assets/assetLimits'
import { ImageValidationError, validateImage } from '@/features/assets/validateImage'
import { pickCanonicalFolder } from '@/services/google/appFolder'
import {
  ASSET_ID_KEY,
  ASSET_SHA256_KEY,
  FOLDER_MIME_TYPE,
  isAssetsFolder,
  UNSEEN_MS,
  UPLOAD_CHUNK_BYTES,
  type AssetDriveApi,
  type DriveApi,
  type DriveMove,
  type UploadProgress,
} from '@/services/google/driveClient'
import { authLossOf, DriveApiError, type AuthLossReason } from '@/services/google/driveErrors'
import type { AccountsRepository } from '@/services/storage/accountsRepository'
import { AssetStorageError, type AssetsRepository } from '@/services/storage/assetsRepository'
import type { Asset, AssetFile, AssetMismatch, AssetsFolderState, AssetSyncProblem } from '@/types/asset'
import type { DriveFile } from '@/types/google'
import { memoryLock, type WithLock } from '@/utils/lock'
import { sha256 } from '@/utils/sha256'
import type { AssetSyncStore } from './assetSyncStore'

/** Not `drivepad:sync`: notes never wait for an image. */
export const ASSETS_LOCK = 'drivepad:assets'

export const REQUEST_TIMEOUT_MS = 30_000
/** One part of an upload (2 MB): long enough for a slow mobile connection. */
export const CHUNK_TIMEOUT_MS = 120_000
export const DOWNLOAD_TIMEOUT_MS = 180_000
/** Kept free in Drive for the text of notes: an image never takes the last of it. */
export const DRIVE_RESERVE_BYTES = 10 * 1024 * 1024
/** Kept free on this device. */
export const LOCAL_RESERVE_BYTES = 50 * 1024 * 1024
/** Attempts after which a problem that is not the network's is taken as definitive (`failed`). */
export const MAX_ATTEMPTS = 8
/** Parts sent again in one upload after interruptions, before it is left for later. */
const MAX_INTERRUPTIONS = 5
/**
 * A look at the files of images, to notice ones deleted in Drive while this device has them: done by every run
 * that lists them anyway, and otherwise once this long after the last listing. Only with an image of this device
 * in Drive; the run that is due is told in `retryAt`, so that nothing else has to happen for it.
 */
export const AUDIT_MS = 24 * 60 * 60_000
/** An image not found, or that failed, is looked at again when it is shown, not more often than this. */
export const RECHECK_MS = 60_000
/** Images of these most recently changed notes come before the others. */
const RECENT_NOTES = 20

/** The run stopped because the account changed, or its owner asked it to. Nothing more is written. */
export class AssetRunCancelled extends Error {
  constructor() {
    super('Sincronização de imagens interrompida')
    this.name = 'AssetRunCancelled'
  }
}

/** The folder of images was created and Drive confirmed it, but has not shown it for a long time. Another is never created. */
export class AssetsFolderUnconfirmed extends Error {
  constructor(folderId: string) {
    super(`A pasta de imagens ${folderId} foi criada e ainda não aparece no Google Drive.`)
    this.name = 'AssetsFolderUnconfirmed'
  }
}

/** Not enough space, here or in Drive: the image waits, and the others go on. */
class SpaceHeld extends Error {
  readonly where: 'drive' | 'local'
  constructor(where: 'drive' | 'local') {
    super(where === 'drive' ? 'drive-quota' : 'local-quota')
    this.where = where
  }
}

/** Drive has a file under the reserved ID, but does not show it yet. */
class NotShownYet extends Error {}

export type AssetRunStatus = 'ok' | 'idle' | 'needs-auth' | 'offline' | 'error' | 'cancelled'

export interface AssetRunResult {
  status: AssetRunStatus
  uploaded: number
  downloaded: number
  restored: number
  /** Images that will be tried again (with backoff), or that failed for good. */
  failed: number
  /** Downloads left for Wi-Fi (or for the user to allow them on mobile data). */
  deferred: number
  /** Earliest time something pending may be tried again. */
  retryAt: number | null
  /** Images now on this device: what shows them can show them again. */
  stored: string[]
  message: string | null
  authReason?: AuthLossReason
}

export interface AssetRunOptions {
  shouldContinue?: () => boolean
  /** Stops the request in progress. */
  signal?: AbortSignal
  /** Images on screen that are not on this device: first, on any network. */
  wanted?: readonly string[]
  /** Downloads that are not for the screen are allowed (Wi-Fi, or allowed on mobile data). */
  background?: boolean
  /** Notes came: an image not found may have been sent since by the device that has it. */
  audit?: boolean
}

export type AssetDrive = AssetDriveApi & Pick<DriveApi, 'generateIds'>

interface Deps {
  /**
   * A client for one account. It must refuse to send anything (AssetRunCancelled) once another account is the
   * connected one: then a request already on its way cannot be followed by another, in the wrong account.
   */
  driveFor: (accountId: string) => AssetDrive
  store: AssetSyncStore
  assets: Pick<AssetsRepository, 'get' | 'exists' | 'check' | 'getBlob' | 'storeAs'>
  accounts: Pick<AccountsRepository, 'get'>
  /** One run at a time across tabs (Web Locks in the app). */
  withLock?: WithLock
  /** Space on this device (`navigator.storage.estimate`); unknown if absent. */
  storageEstimate?: () => Promise<{ quota?: number; usage?: number } | undefined>
}

type Task = { record: AssetFile; kind: 'upload' | 'download'; rank: number; recency: number }

/** What a Drive file says about itself, before anything is downloaded. */
function inspect(file: DriveFile): { state: 'ok' | 'damaged' | 'unverified'; sha256: string | null; size: number | null } {
  const sha = file.sha256Checksum ?? null
  const size = file.size !== undefined && file.size !== '' ? Number(file.size) : null
  // Drive may not have computed it yet.
  if (!sha || size === null || !Number.isFinite(size)) return { state: 'unverified', sha256: sha, size }
  const declared = file.appProperties?.[ASSET_SHA256_KEY]
  if (declared !== sha || size <= 0 || size > IMAGE_MAX_BYTES) return { state: 'damaged', sha256: sha, size }
  return { state: 'ok', sha256: sha, size }
}

const mismatch = (file: DriveFile, kind: AssetMismatch['kind']): Omit<AssetMismatch, 'foundAt'> => {
  const { sha256: sha, size } = inspect(file)
  return { driveFileId: file.id, kind, size, sha256: sha }
}

/** The oldest; ties by ID. The same rule everywhere, so devices agree. */
const canonical = (files: readonly DriveFile[]) =>
  [...files].sort((a, b) => Date.parse(a.createdTime) - Date.parse(b.createdTime) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0]

function withTimeout(signal: AbortSignal, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms)
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([signal, timeout])
  const controller = new AbortController()
  const abort = () => controller.abort()
  signal.addEventListener('abort', abort, { once: true })
  timeout.addEventListener('abort', abort, { once: true })
  return controller.signal
}

const isTransient = (error: unknown) => error instanceof DriveApiError && (error.kind === 'network' || error.kind === 'server' || error.kind === 'rate-limit')
const statusOf = (error: unknown) => (error instanceof DriveApiError ? error.status : 0)
/** The address of the upload no longer works (expired after a week, or Drive dropped it): start again. */
const sessionGone = (error: unknown) => error instanceof DriveApiError && (error.kind === 'not-found' || error.status === 410)

/**
 * An image not in Drive may only not be there yet: the note came first, and the device with the image has not
 * sent it. It is looked for again, waiting longer each time; after that, when it is shown, and when notes came
 * (the device with it may have been back).
 */
const stillLooking = (record: AssetFile, now: number, notesCame: boolean) =>
  record.retryCount < MAX_ATTEMPTS ? record.nextAttemptAt <= now : notesCame && now - (record.checkedAt ?? 0) >= RECHECK_MS

function emptyResult(): AssetRunResult {
  return { status: 'ok', uploaded: 0, downloaded: 0, restored: 0, failed: 0, deferred: 0, retryAt: null, stored: [], message: null }
}

const MESSAGES: Partial<Record<AssetRunStatus, string>> = {
  'needs-auth': 'Autorização do Google necessária para sincronizar as imagens.',
  offline: 'Sem conexão com o Google Drive. As imagens serão sincronizadas depois.',
  error: 'Algumas imagens não foram sincronizadas. Nova tentativa em breve.',
}

/**
 * Sync of images with Drive (docs/ARCHITECTURE.md §11.8). Apart from the sync of notes: its own lock, its own
 * records (`assetFiles`), and nothing of it can hold up or fail a note.
 *
 * Images are immutable. Each is sent once, as a new file with an ID reserved beforehand; a file is never updated,
 * replaced or deleted. One transfer at a time.
 */
export function createAssetSyncEngine({ driveFor, store, assets, accounts, withLock = memoryLock, storageEstimate }: Deps) {
  /**
   * Uploads cut off in this tab, by account and image: a later run goes on from the byte Drive has. In memory only
   * and never stored, as their address works without a token. A closed tab loses them: then the reserved ID is
   * looked at, and a new upload is started under it.
   */
  const openUploads = new Map<string, { accountId: string; reservedId: string; sha256: string; url: string }>()
  const uploadKey = (accountId: string, assetId: string) => `${accountId}/${assetId}`

  async function run(accountId: string, options: AssetRunOptions = {}): Promise<AssetRunResult> {
    const { shouldContinue = () => true, signal = new AbortController().signal, background = true, audit = false } = options
    const wanted = new Set(options.wanted ?? [])
    const result = emptyResult()
    const guard = () => {
      if (signal.aborted || !shouldContinue()) throw new AssetRunCancelled()
    }
    const tryAgainAt = (time: number) => {
      result.retryAt = result.retryAt === null ? time : Math.min(result.retryAt, time)
    }

    return withLock(ASSETS_LOCK, async () => {
      try {
        guard()
        // Another account's uploads are never taken up here.
        for (const [key, open] of openUploads) if (open.accountId !== accountId) openUploads.delete(key)
        await store.resetInterrupted(accountId)
        const references = await store.references(accountId)
        await store.ensureRecords(accountId, [...references.keys()])
        const records = (await store.records(accountId)).filter((r) => references.has(r.assetId))
        const recentCut = [...new Set(references.values())].sort((a, b) => b - a)[RECENT_NOTES - 1] ?? 0
        const now = store.now()
        const local = new Map<string, boolean>()
        for (const r of records) local.set(r.assetId, await assets.exists(r.assetId))

        // ---- What there is to do, before any request ----
        const tasks: Task[] = []
        for (const record of records) {
          const here = local.get(record.assetId)!
          const shown = wanted.has(record.assetId)
          const lookAgain = shown && now - (record.checkedAt ?? 0) >= RECHECK_MS
          const due = record.nextAttemptAt <= now || lookAgain
          const recency = references.get(record.assetId) ?? 0
          if (here) {
            // Missing, and here now (put back on this device): it goes at once.
            if ((record.status === 'pending' && due) || record.status === 'missing') tasks.push({ record, kind: 'upload', rank: 1, recency })
            continue
          }
          if (!(record.status === 'failed' ? lookAgain : record.status === 'missing' ? lookAgain || stillLooking(record, now, audit) : due)) continue
          const rank = shown ? 0 : recency >= recentCut ? 2 : 3
          if (rank > 0 && !background) {
            result.deferred++
            continue
          }
          tasks.push({ record, kind: 'download', rank, recency })
        }
        const folderState = await store.folder(accountId)
        const sentFromHere = records.some((r) => r.status === 'synced' && local.get(r.assetId))
        const auditAt = (folderState?.checkedAt ?? 0) + AUDIT_MS
        const auditDue = sentFromHere && now >= auditAt

        if (tasks.length === 0 && !auditDue) {
          result.status = 'idle'
          if (sentFromHere) tryAgainAt(auditAt)
          for (const r of records) {
            const waiting = r.status === 'pending' || (r.status === 'missing' && r.retryCount < MAX_ATTEMPTS)
            if (waiting && r.nextAttemptAt > now && (local.get(r.assetId) || background)) tryAgainAt(r.nextAttemptAt)
          }
          return result
        }

        // ---- Drive ----
        const account = await accounts.get(accountId)
        // The DrivePad folder is the sync of notes' to prepare: until it does, there is nowhere to send to.
        if (!account?.folderId || account.folderUnseenSince !== undefined) {
          result.status = 'idle'
          return result
        }
        const drive = driveFor(accountId)
        guard()
        const folder = await ensureFolder(drive, accountId, account.folderId, guard)
        guard()
        const remote = new Map<string, DriveFile[]>()
        for (const file of await drive.listAssetFiles(folder.sources)) {
          const id = file.appProperties?.[ASSET_ID_KEY]?.toLowerCase()
          if (id && file.mimeType !== FOLDER_MIME_TYPE) remote.set(id, [...(remote.get(id) ?? []), file])
        }
        guard()
        await store.setFolder(accountId, { ...((await store.folder(accountId)) ?? { rootId: account.folderId, folderId: folder.id }), checkedAt: store.now() })

        /** In the folder in use (not in the trash, nor in a lost folder). */
        const inPlace = (file: DriveFile) => !file.trashed && (file.parents ?? []).some((p) => folder.live.includes(p))
        const sameAs = (asset: Asset) => (file: DriveFile) => {
          const seen = inspect(file)
          return seen.state === 'ok' && seen.sha256 === asset.sha256 && seen.size === asset.size
        }

        // Synced, and here: is its file still in Drive? If not, it is sent again (or taken out of the trash). Done
        // in every run, as the listing is there anyway. One the listing does not show is read by its ID first: a
        // listing lags behind, and a file sent a moment ago must not be sent twice.
        for (const record of records) {
          if (record.status !== 'synced' || !local.get(record.assetId) || tasks.some((t) => t.record === record)) continue
          const asset = await assets.get(record.assetId)
          if (!asset) continue
          const there = (file: DriveFile | null | undefined) => !!file && inPlace(file) && sameAs(asset)(file)
          if (there((remote.get(record.assetId) ?? []).find((f) => f.id === record.driveFileId))) continue
          if (record.driveFileId && there(await drive.getAssetFile(record.driveFileId))) continue
          guard()
          tasks.push({ record, kind: 'upload', rank: 1, recency: references.get(record.assetId) ?? 0 })
        }
        tasks.sort((a, b) => a.rank - b.rank || b.recency - a.recency)

        // ---- One at a time ----
        let driveFree: number | undefined
        let holdUploads = false
        let holdDownloads = false

        const moveInto = (file: DriveFile): DriveMove | undefined =>
          (file.parents ?? []).some((p) => folder.live.includes(p)) ? undefined : { from: file.parents?.[0] ?? folder.id, to: folder.id }

        async function restore(file: DriveFile): Promise<DriveFile> {
          const restored = await drive.restoreAssetFile(file.id, moveInto(file))
          guard()
          result.restored++
          return restored
        }

        async function upload(record: AssetFile) {
          const { assetId } = record
          if (holdUploads) throw new SpaceHeld('drive')
          const asset = await assets.get(assetId)
          const state = await assets.check(assetId)
          // Damaged bytes are never sent: the copy in Drive, if any, may be the good one.
          if (!asset || state === 'damaged') {
            openUploads.delete(uploadKey(accountId, assetId))
            await store.fail(accountId, assetId, 'local-damaged')
            result.failed++
            return
          }
          if (state !== 'ok') return
          const files = remote.get(assetId) ?? []
          const same = files.filter(sameAs(asset))
          await store.addMismatches(
            accountId,
            assetId,
            files.filter((f) => !same.includes(f) && inspect(f).state !== 'unverified').map((f) => mismatch(f, inspect(f).state === 'ok' ? 'different' : 'damaged')),
          )
          // Already there: from an earlier attempt, a lost answer, or another device.
          const live = same.filter(inPlace)
          const there = live.find((f) => f.id === record.driveFileId) ?? (live.length ? canonical(live) : null)
          if (there) {
            guard()
            await store.synced(accountId, assetId, there.id)
            return
          }
          if (same.length) {
            const restored = await restore(canonical(same))
            await store.synced(accountId, assetId, restored.id)
            return
          }
          const blob = await assets.getBlob(assetId)
          if (!blob) return
          await send(record, asset, blob)
        }

        async function send(record: AssetFile, asset: Asset, blob: Blob) {
          const { assetId } = record
          if (driveFree === undefined) {
            const { limit, usage } = await drive.getStorageQuota()
            driveFree = limit === null ? Infinity : limit - usage - DRIVE_RESERVE_BYTES
          }
          if (asset.size > driveFree) throw new SpaceHeld('drive')
          let reserved = record.reservedDriveId
          const key = uploadKey(accountId, assetId)
          const newId = async () => {
            reserved = null
            openUploads.delete(key)
            await store.reserve(accountId, assetId, null)
          }
          for (let round = 0; round < 3; round++) {
            guard()
            if (!reserved) {
              ;[reserved] = await drive.generateIds(1)
              guard()
              await store.reserve(accountId, assetId, reserved)
            }
            await store.uploading(accountId, assetId)
            // A repeat looks at the reserved ID first: the last attempt may have finished, and its answer been lost.
            const existing = await drive.getAssetFile(reserved)
            guard()
            if (existing) {
              const seen = inspect(existing)
              if (seen.state === 'unverified') throw new NotShownYet()
              if (sameAs(asset)(existing)) {
                await store.synced(accountId, assetId, (existing.trashed ? await restore(existing) : existing).id)
                result.uploaded++
                return
              }
              // Not these bytes: it stays as it is, and another ID is used.
              await store.addMismatches(accountId, assetId, [mismatch(existing, seen.state === 'ok' ? 'different' : 'damaged')])
              await newId()
              continue
            }
            // An upload of these bytes under this ID, cut off earlier in this tab: it goes on.
            const open = openUploads.get(key)
            const resume = open?.reservedId === reserved && open.sha256 === asset.sha256
            let session: string
            if (resume) session = open.url
            else {
              openUploads.delete(key)
              try {
                session = await drive.startAssetUpload(folder.id, { id: reserved, assetId, sha256: asset.sha256, mime: asset.mime, size: asset.size }, withTimeout(signal, REQUEST_TIMEOUT_MS))
              } catch (error) {
                guard()
                // In use, although reading it by ID did not show it yet: the next attempt looks again.
                if (statusOf(error) === 409) throw new NotShownYet()
                if (statusOf(error) === 400) {
                  await newId()
                  continue
                }
                throw error
              }
              openUploads.set(key, { accountId, reservedId: reserved, sha256: asset.sha256, url: session })
            }
            const sent = await sendBytes(session, blob, asset.size, resume)
            if (sent === 'new-id') {
              await newId()
              continue
            }
            // The address stopped working: the upload may have finished, so the reserved ID is looked at again.
            if (sent === 'start-again') {
              openUploads.delete(key)
              continue
            }
            openUploads.delete(key)
            const seen = inspect(sent)
            const file = seen.state === 'unverified' ? await drive.getAssetFile(sent.id) : sent
            guard()
            if (!file || inspect(file).state === 'unverified') throw new NotShownYet()
            if (!sameAs(asset)(file)) {
              await store.addMismatches(accountId, assetId, [mismatch(file, 'damaged')])
              throw new Error('damaged-upload')
            }
            await store.synced(accountId, assetId, file.id)
            driveFree -= asset.size
            result.uploaded++
            return
          }
          throw new Error('O envio não se concluiu')
        }

        /**
         * Sends the bytes in parts; after an interruption, or for an upload taken up again (`resume`), asks Drive
         * how far it got and goes on from there.
         */
        async function sendBytes(session: string, blob: Blob, total: number, resume: boolean): Promise<DriveFile | 'start-again' | 'new-id'> {
          let offset = 0
          let interruptions = 0
          /** Drive may look at the reserved ID only when the last part arrives (scripts/drive-check, 5.4). */
          const refusedId = (error: unknown) => {
            // In use: a file under it, not shown yet. The next attempt looks at it again.
            if (statusOf(error) === 409) throw new NotShownYet()
            return statusOf(error) === 400
          }
          if (resume) {
            try {
              const asked = await drive.askAssetUpload(session, total, withTimeout(signal, REQUEST_TIMEOUT_MS))
              guard()
              if ('done' in asked) return asked.done
              offset = Math.min(asked.received, total)
            } catch (error) {
              guard()
              if (sessionGone(error)) return 'start-again'
              throw error
            }
          }
          for (;;) {
            guard()
            let progress: UploadProgress
            try {
              const end = Math.min(offset + UPLOAD_CHUNK_BYTES, total)
              progress = await drive.sendAssetChunk(session, blob.slice(offset, end), offset, total, withTimeout(signal, CHUNK_TIMEOUT_MS))
            } catch (error) {
              guard()
              if (sessionGone(error)) return 'start-again'
              if (refusedId(error)) return 'new-id'
              if (!isTransient(error) || ++interruptions > MAX_INTERRUPTIONS) throw error
              try {
                progress = await drive.askAssetUpload(session, total, withTimeout(signal, REQUEST_TIMEOUT_MS))
              } catch (asked) {
                guard()
                if (sessionGone(asked)) return 'start-again'
                throw asked
              }
            }
            if ('done' in progress) return progress.done
            if (progress.received <= offset && ++interruptions > MAX_INTERRUPTIONS) throw new DriveApiError('network', 0, 'O envio não avança')
            offset = Math.min(progress.received, total)
          }
        }

        async function download(record: AssetFile) {
          const { assetId } = record
          if (holdDownloads) throw new SpaceHeld('local')
          const files = remote.get(assetId) ?? []
          const valid = files.filter((f) => inspect(f).state === 'ok')
          await store.addMismatches(
            accountId,
            assetId,
            files.filter((f) => inspect(f).state === 'damaged').map((f) => mismatch(f, 'damaged')),
          )
          // Two different images with this ID: neither is chosen.
          if (new Set(valid.map((f) => inspect(f).sha256)).size > 1) {
            await store.addMismatches(accountId, assetId, valid.map((f) => mismatch(f, 'different')))
            await store.fail(accountId, assetId, 'divergent')
            result.failed++
            return
          }
          if (valid.length === 0) {
            if (files.some((f) => inspect(f).state === 'unverified')) throw new NotShownYet()
            tryAgainAt(await store.missing(accountId, assetId))
            return
          }
          const live = valid.filter(inPlace)
          let file = live.find((f) => f.id === record.driveFileId) ?? (live.length ? canonical(live) : null)
          // In the trash, or in a lost folder: back first, so that it is in Drive for the other devices too.
          if (!file) file = await restore(canonical(valid))
          const { sha256: expected, size } = inspect(file)
          if (!expected || size === null) throw new NotShownYet()

          const estimate = await storageEstimate?.().catch(() => undefined)
          if (estimate?.quota !== undefined && estimate.quota - (estimate.usage ?? 0) - LOCAL_RESERVE_BYTES < size) throw new SpaceHeld('local')
          guard()
          const blob = await drive.downloadAsset(file.id, withTimeout(signal, DOWNLOAD_TIMEOUT_MS))
          guard()
          if (blob.size !== size) throw new DriveApiError('network', 0, 'Download interrompido')
          const bytes = new Uint8Array(await blob.arrayBuffer())
          if ((await sha256(bytes)) !== expected) throw new Error('damaged-download')
          let image
          try {
            image = await validateImage(new Blob([bytes]))
          } catch (error) {
            if (!(error instanceof ImageValidationError)) throw error
            await store.addMismatches(accountId, assetId, [mismatch(file, 'damaged')])
            await store.fail(accountId, assetId, 'invalid-image')
            result.failed++
            return
          }
          guard()
          const stored = await assets.storeAs(assetId, image)
          if (stored === 'different') {
            // Another image under this ID is here already: both are kept, and neither replaces the other.
            await store.addMismatches(accountId, assetId, [mismatch(file, 'different')])
            await store.fail(accountId, assetId, 'divergent')
            result.failed++
            return
          }
          await store.synced(accountId, assetId, file.id)
          result.downloaded++
          result.stored.push(assetId)
        }

        for (const task of tasks) {
          guard()
          const { assetId } = task.record
          try {
            if (task.kind === 'upload') await upload(task.record)
            else await download(task.record)
          } catch (error) {
            if (error instanceof AssetRunCancelled || authLossOf(error)) {
              await store.release(accountId, assetId)
              throw error
            }
            result.failed++
            if (error instanceof SpaceHeld || (error instanceof AssetStorageError && error.kind === 'quota') || (error instanceof DriveApiError && error.kind === 'storage-quota')) {
              const local = error instanceof AssetStorageError || (error instanceof SpaceHeld && error.where === 'local')
              if (local) holdDownloads = true
              else holdUploads = true
              tryAgainAt(await store.retryLater(accountId, assetId, local ? 'local-quota' : 'drive-quota'))
              continue
            }
            if (error instanceof NotShownYet) {
              openUploads.delete(uploadKey(accountId, assetId))
              tryAgainAt(await store.retryLater(accountId, assetId, 'unseen'))
              continue
            }
            if (isTransient(error)) {
              tryAgainAt(await store.retryLater(accountId, assetId, 'network'))
              // The network is the problem, not this image: the others would fail the same way.
              throw error
            }
            const problem: AssetSyncProblem | string =
              error instanceof Error && error.message === 'damaged-download' ? 'damaged-download' : error instanceof DriveApiError ? 'refused' : error instanceof Error ? error.message : 'refused'
            if (task.record.retryCount + 1 >= MAX_ATTEMPTS) {
              openUploads.delete(uploadKey(accountId, assetId))
              await store.fail(accountId, assetId, problem)
            }
            else tryAgainAt(await store.retryLater(accountId, assetId, problem))
            console.warn(`Image ${assetId} not synced:`, error)
          }
        }
        if (result.failed > 0) {
          result.status = 'error'
          result.message = MESSAGES.error!
        }
      } catch (error) {
        result.status =
          error instanceof AssetRunCancelled ? 'cancelled' : authLossOf(error) ? 'needs-auth' : error instanceof DriveApiError && error.kind === 'network' ? 'offline' : 'error'
        result.message = MESSAGES[result.status] ?? null
        const lost = authLossOf(error)
        if (lost) result.authReason = lost
        if (result.status === 'error') {
          if (error instanceof AssetsFolderUnconfirmed) result.message = error.message
          if (error instanceof DriveApiError && error.retryable && result.retryAt === null) tryAgainAt(store.now() + 60_000)
          console.warn('Image sync stopped:', error)
        }
      }
      return result
    })
  }

  /**
   * The folder of images inside the DrivePad folder, created if there is none. The same protections as the
   * DrivePad folder (docs/ARCHITECTURE.md §7): its ID is reserved before it is created and kept before anything
   * else; one that Drive confirmed and does not show yet is waited for, and never created again; with several,
   * the oldest is used, and the files of all are looked at. A folder that was lost still counts as a place to
   * restore images from.
   */
  async function ensureFolder(drive: AssetDrive, accountId: string, rootId: string, guard: () => void) {
    let state: AssetsFolderState = (await store.folder(accountId)) ?? { rootId, folderId: null }
    if (state.rootId !== rootId) {
      // Another DrivePad folder: the old folder of images is lost with it, and is only somewhere to restore from.
      state = { rootId, folderId: null, lostIds: [state.folderId, ...(state.lostIds ?? [])].filter((id): id is string => !!id) }
      await store.setFolder(accountId, state)
    }
    const save = async (patch: Partial<AssetsFolderState>) => {
      guard()
      state = { ...state, ...patch }
      await store.setFolder(accountId, state)
    }
    const result = (id: string, live: string[]) => ({ id, live, sources: [...new Set([...live, ...(state.lostIds ?? [])])] })

    let current: DriveFile | null = null
    /** Created here, and Drive does not show it yet. */
    let waiting: string | null = null
    if (state.folderId) {
      const found = await drive.getAssetFile(state.folderId)
      if (found && !found.trashed && isAssetsFolder(found) && found.parents?.includes(rootId)) {
        current = found
        if (state.unseenSince !== undefined) await save({ unseenSince: undefined })
      } else if (!found && state.unseenSince !== undefined) {
        // Created here and never shown yet: not finding it does not mean it is gone.
        waiting = state.folderId
      } else {
        await save({ folderId: null, lostIds: [state.folderId, ...(state.lostIds ?? [])] })
      }
    }

    // Trashed ones too: a device that never knew the folder can still restore the images in it.
    const inRoot = (await drive.listAssetFiles([rootId])).filter(isAssetsFolder)
    guard()
    const trashed = inRoot.filter((f) => f.trashed).map((f) => f.id)
    if (trashed.some((id) => !(state.lostIds ?? []).includes(id))) await save({ lostIds: [...(state.lostIds ?? []), ...trashed] })
    const found = inRoot.filter((f) => !f.trashed)
    if (waiting) {
      // The others shown (another device made one at the same time) are looked at too: their images are not missed.
      const others = found.filter((f) => f.id !== waiting).map((f) => f.id)
      if (store.now() - state.unseenSince! < UNSEEN_MS) return result(waiting, [waiting, ...others])
      if (others.length === 0) throw new AssetsFolderUnconfirmed(waiting)
      // Never shown, and there are others: they are used, and it stays a place to restore from.
      await save({ folderId: null, unseenSince: undefined, lostIds: [waiting, ...(state.lostIds ?? [])] })
    }
    const candidates = current && !found.some((f) => f.id === current.id) ? [current, ...found] : found
    if (candidates.length > 0) {
      const chosen = pickCanonicalFolder(candidates)
      if (chosen.id !== state.folderId) await save({ folderId: chosen.id, reservedId: undefined, unseenSince: undefined })
      return result(chosen.id, [chosen.id, ...candidates.filter((f) => f.id !== chosen.id).map((f) => f.id)])
    }

    let reserved = state.reservedId
    if (!reserved) {
      ;[reserved] = await drive.generateIds(1)
      await save({ reservedId: reserved })
    }
    guard()
    let created: DriveFile
    try {
      created = await drive.createAssetsFolder(rootId, reserved)
    } catch (error) {
      if (statusOf(error) === 409) {
        // Created by an earlier attempt whose answer was lost.
        await save({ folderId: reserved, reservedId: undefined, unseenSince: store.now() })
        return result(reserved, [reserved])
      }
      if (statusOf(error) === 400) await save({ reservedId: undefined })
      throw error
    }
    // Before anything else that may fail: without its ID, the next attempt could create a second one.
    await save({ folderId: created.id, reservedId: undefined, unseenSince: store.now() })
    if (await drive.getAssetFile(created.id).catch(() => null)) await save({ unseenSince: undefined })
    return result(created.id, [created.id])
  }

  return { run }
}

export type AssetSyncEngine = ReturnType<typeof createAssetSyncEngine>
