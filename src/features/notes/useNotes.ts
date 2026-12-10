import { useLiveQuery } from 'dexie-react-hooks'
import { notesRepository } from '@/services/storage/notesRepository'
import type { Note } from '@/types/note'

/** Live list of active notes, most recent first. `undefined` while loading. */
export function useNotes(): Note[] | undefined {
  return useLiveQuery(() => notesRepository.listActive(), [])
}
