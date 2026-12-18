import { useCallback, useMemo, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { toast } from 'sonner'
import { reportStorageError } from '@/lib/reportStorageError'
import { foldersRepository } from '@/services/storage/foldersRepository'
import { notesRepository } from '@/services/storage/notesRepository'
import { settingsRepository } from '@/services/storage/settingsRepository'
import type { Folder } from '@/types/folder'
import type { DriveAccount } from '@/types/google'
import type { Preferences } from '@/types/settings'
import { displayTitle } from '@/features/notes/displayName'
import { ancestryOf, byId, folderIdOf, folderPath, ROOT_LABEL, subtreeIds, type FolderResult } from './folderRules'

export interface MovableItem {
  type: 'note' | 'folder'
  id: string
}

export interface FolderWorkspace {
  /** Live folders; empty while loading. */
  list: readonly Folder[]
  map: ReadonlyMap<string, Folder>
  expanded: ReadonlySet<string>
  setExpanded(ids: readonly string[], expanded: boolean): void
  /** Expands every folder on the way to it, itself included. */
  reveal(folderId: string | null): void
  /** The same, but only in this tab: the open folders are otherwise shared by all. */
  revealHere(folderId: string): void
  create(name: string, parentId: string | null): Promise<FolderResult<unknown>>
  rename(id: string, name: string): Promise<FolderResult<unknown>>
  /** Tells the user how it went; false if it did not move. */
  move(item: MovableItem, targetId: string | null): Promise<boolean>
  /** The notes inside go to the root. */
  remove(id: string): Promise<void>
  link(id: string, account: DriveAccount): Promise<void>
}

const STORAGE_ERROR = { ok: false, error: 'Erro ao gravar no dispositivo.' } as const
const NONE: readonly Folder[] = []

export function useFolderWorkspace(accountId: string | null, preferences: Preferences): FolderWorkspace {
  const list = useLiveQuery(() => foldersRepository.listActive(), []) ?? NONE
  const map = useMemo(() => byId(list), [list])
  const [openHere, setOpenHere] = useState<readonly string[]>([])
  const expanded = useMemo(() => new Set([...preferences.expandedFolders, ...openHere]), [preferences.expandedFolders, openHere])

  const setExpanded = useCallback((ids: readonly string[], on: boolean) => {
    if (!on) setOpenHere((open) => (open.length === 0 ? open : open.filter((id) => !ids.includes(id))))
    void settingsRepository.setFoldersExpanded(ids, on).catch((error) => console.error('Saving expanded folders failed', error))
  }, [])

  const reveal = useCallback(
    (folderId: string | null) => {
      const closed = ancestryOf(map, folderId).map((f) => f.id).filter((id) => !expanded.has(id))
      if (closed.length > 0) setExpanded(closed, true)
    },
    [map, expanded, setExpanded],
  )

  const revealHere = useCallback((folderId: string) => setOpenHere(ancestryOf(map, folderId).map((f) => f.id)), [map])

  const create = useCallback(
    async (name: string, parentId: string | null): Promise<FolderResult<unknown>> => {
      try {
        const result = await foldersRepository.create({ name, parentId, accountId })
        if (result.ok) reveal(parentId)
        return result
      } catch (error) {
        reportStorageError('Não foi possível criar a pasta.', error)
        return STORAGE_ERROR
      }
    },
    [accountId, reveal],
  )

  const rename = useCallback(async (id: string, name: string): Promise<FolderResult<unknown>> => {
    try {
      return await foldersRepository.rename(id, name)
    } catch (error) {
      reportStorageError('Não foi possível renomear a pasta.', error)
      return STORAGE_ERROR
    }
  }, [])

  const move = useCallback(
    async ({ type, id }: MovableItem, targetId: string | null) => {
      const repository = type === 'note' ? notesRepository : foldersRepository
      const attempt = async (to: string | null) => {
        try {
          const result = await repository.move(id, to)
          if (!result.ok) toast.error(result.error)
          return result.ok
        } catch (error) {
          reportStorageError('Não foi possível mover.', error)
          return false
        }
      }
      const item = type === 'note' ? await notesRepository.get(id) : await foldersRepository.get(id)
      if (!item) return false
      const from = 'parentId' in item ? item.parentId : folderIdOf(item)
      if (!(await attempt(targetId))) return false
      const name = 'name' in item ? item.name : displayTitle(item.title)
      toast(targetId === null ? `"${name}" foi movida para a raiz.` : `"${name}" foi movida para ${folderPath(map, targetId)}.`, {
        duration: 8000,
        action: { label: 'Desfazer', onClick: () => void attempt(from) },
      })
      return true
    },
    [map],
  )

  const remove = useCallback(
    async (id: string) => {
      try {
        const name = map.get(id)?.name ?? 'Pasta'
        const inDrive = subtreeIds([...map.values()], id).some((i) => (map.get(i)?.driveFolderId ?? null) !== null)
        const removed = await foldersRepository.remove(id)
        if (!removed) return
        setExpanded([id], false)
        toast(`A pasta "${name}" foi excluída.`, {
          description:
            [
              removed.notes === 1 && `A anotação dela está na ${ROOT_LABEL.toLowerCase()}.`,
              removed.notes > 1 && `As ${removed.notes} anotações dela estão na ${ROOT_LABEL.toLowerCase()}.`,
              inDrive && 'A pasta continua no Google Drive, sem as anotações.',
            ]
              .filter(Boolean)
              .join(' ') || undefined,
        })
      } catch (error) {
        reportStorageError('Não foi possível excluir a pasta.', error)
      }
    },
    [map, setExpanded],
  )

  const link = useCallback(async (id: string, account: DriveAccount) => {
    try {
      const linked = await foldersRepository.linkToAccount(id, account.accountId)
      if (linked) toast.success(`A pasta e o que há nela serão sincronizados com ${account.email}.`)
      else toast.error('A pasta está dentro de uma pasta de outra conta Google.')
    } catch (error) {
      reportStorageError('Não foi possível vincular a pasta.', error)
    }
  }, [])

  return useMemo(
    () => ({ list, map, expanded, setExpanded, reveal, revealHere, create, rename, move, remove, link }),
    [list, map, expanded, setExpanded, reveal, revealHere, create, rename, move, remove, link],
  )
}
