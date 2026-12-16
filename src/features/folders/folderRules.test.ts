import { describe, expect, it } from 'vitest'
import type { Folder } from '@/types/folder'
import {
  ancestryOf,
  byId,
  FOLDER_MAX_DEPTH,
  folderMoveError,
  folderNameFromRemote,
  folderPath,
  noteMoveError,
  repairHierarchy,
  subtreeIds,
  uniqueFolderName,
  validateFolderName,
  withDepth,
} from './folderRules'

const folder = (id: string, parentId: string | null = null, rest: Partial<Folder> = {}): Folder => ({
  id,
  name: id.toUpperCase(),
  parentId,
  accountId: 'alice',
  createdAt: 1,
  updatedAt: 1,
  deletedAt: null,
  syncStatus: 'synced',
  driveFolderId: `drive-${id}`,
  remoteName: id.toUpperCase(),
  remoteVersion: '1',
  syncedName: id.toUpperCase(),
  syncedParentId: parentId,
  ...rest,
})
/** A folder moved here and not sent yet. */
const moved = (id: string, parentId: string | null, from: string | null = null) => folder(id, parentId, { syncedParentId: from })

describe('names', () => {
  it('trims, refuses empty names and duplicates among siblings whatever the case', () => {
    expect(validateFolderName('  Estudos  ', [])).toEqual({ ok: true, value: 'Estudos' })
    expect(validateFolderName('   ', []).ok).toBe(false)
    expect(validateFolderName('estudos', ['Estudos']).ok).toBe(false)
    expect(validateFolderName('con', []).ok).toBe(false)
    expect(validateFolderName('a/b:c', [])).toEqual({ ok: true, value: 'a b c' })
  })
  it('uniqueFolderName numbers clashes', () => {
    expect(uniqueFolderName('A', ['a', 'A 2'])).toBe('A 3')
  })
  it('a Drive name with characters the app does not use still gives a usable name', () => {
    expect(folderNameFromRemote('2024/2025')).toBe('2024 2025')
    expect(folderNameFromRemote('///')).toBe('Pasta')
  })
})

describe('hierarchy', () => {
  const tree = [folder('a'), folder('b', 'a'), folder('c', 'b'), folder('d')]
  const map = byId(tree)
  it('paths, ancestry and subtree', () => {
    expect(folderPath(map, 'c')).toBe('A / B / C')
    expect(folderPath(map, null)).toBe('Raiz')
    expect(ancestryOf(map, 'c').map((f) => f.id)).toEqual(['a', 'b', 'c'])
    expect(subtreeIds(tree, 'a')).toEqual(['a', 'b', 'c'])
  })
  it('refuses itself, descendants, the same place, a missing place and another account', () => {
    expect(folderMoveError(map.get('a')!, 'a', map)).toMatch(/dela mesma/)
    expect(folderMoveError(map.get('a')!, 'c', map)).toMatch(/subpasta/)
    expect(folderMoveError(map.get('b')!, 'a', map)).toMatch(/já está/)
    expect(folderMoveError(map.get('a')!, 'nope', map)).toMatch(/não existe/)
    expect(folderMoveError(map.get('a')!, 'd', map)).toBeNull()
    expect(folderMoveError(map.get('c')!, null, map)).toBeNull()
    const bobs = byId([...tree, folder('x', null, { accountId: 'bob' })])
    expect(folderMoveError(bobs.get('a')!, 'x', bobs)).toMatch(/outra conta/)
    expect(noteMoveError({ accountId: 'alice', folderId: null }, 'x', bobs)).toMatch(/outra conta/)
    expect(noteMoveError({ accountId: 'alice' }, null, bobs)).toMatch(/já está/) // no field = root
  })
  it('refuses a name clash at the destination', () => {
    const clash = byId([...tree, folder('e', 'd', { name: 'b' })])
    expect(folderMoveError(clash.get('b')!, 'd', clash)).toMatch(/Já existe/)
  })
  it('handles thousands of levels without overflowing the stack, and limits depth on moves', () => {
    const deep = Array.from({ length: 20_000 }, (_, i) => folder(`f${i}`, i === 0 ? null : `f${i - 1}`))
    expect(subtreeIds(deep, 'f0')).toHaveLength(20_000)
    expect(withDepth(deep).at(-1)?.depth).toBe(19_999)
    repairHierarchy(deep.slice(0, 3000))
    const chain = [...Array.from({ length: FOLDER_MAX_DEPTH }, (_, i) => folder(`f${i}`, i === 0 ? null : `f${i - 1}`)), folder('z')]
    expect(folderMoveError(chain.at(-1)!, `f${FOLDER_MAX_DEPTH - 1}`, byId(chain))).toMatch(/níveis/)
  })
})

describe('repairHierarchy', () => {
  it('leaves a valid tree alone', () => {
    const tree = [folder('a'), folder('b', 'a')]
    const before = structuredClone(tree)
    repairHierarchy(tree)
    expect(tree).toEqual(before)
  })
  it('undoes the local move that closes a cycle, keeping the one Drive already has', () => {
    const tree = [folder('a', 'b'), moved('b', 'a')]
    repairHierarchy(tree)
    expect(tree.map((f) => f.parentId)).toEqual(['b', null])
  })
  it('a longer cycle, and data without any local move, always end as a tree', () => {
    for (const tree of [
      [folder('a', 'c'), moved('b', 'a'), moved('c', 'b')],
      [folder('a', 'b'), folder('b', 'a')],
      [folder('a', 'a')],
    ]) {
      repairHierarchy(tree)
      expect(withDepth(tree)).toHaveLength(tree.length)
    }
  })
  it('sends orphans to the root', () => {
    const tree = [folder('b', 'gone')]
    repairHierarchy(tree)
    expect(tree[0].parentId).toBeNull()
  })
  it('renames the same duplicate on every device, and prefers renaming what is not in Drive yet', () => {
    const tree = () => [folder('a', null, { name: 'Estudos' }), folder('b', null, { name: 'estudos' })]
    const [one, two] = [tree(), tree().reverse()]
    repairHierarchy(one)
    repairHierarchy(two)
    expect(Object.fromEntries(one.map((f) => [f.id, f.name]))).toEqual({ a: 'Estudos', b: 'estudos 2' })
    expect(Object.fromEntries(two.map((f) => [f.id, f.name]))).toEqual({ a: 'Estudos', b: 'estudos 2' })
    const local = [folder('a', null, { name: 'X', driveFolderId: null }), folder('b', null, { name: 'X' })]
    repairHierarchy(local)
    expect(local.map((f) => f.name)).toEqual(['X 2', 'X'])
  })
})
