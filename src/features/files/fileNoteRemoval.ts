import type { Note } from '@/types/note'

/**
 * Deleting a note that came from a file of this computer: the same deletion as any other note (local tombstone,
 * the copy in the DrivePad folder of Drive to its trash when the deletion is synced, undo), only named for what it
 * is. The file on the computer is a different thing, which DrivePad never deletes: nothing here touches it.
 */

export const REMOVE_FROM_DRIVEPAD = 'Remover do DrivePad'

/** Opened from a file of this computer (and still tied to it). */
export const isFromFile = (note: Pick<Note, 'localFile'> | null | undefined): boolean => note?.localFile !== undefined

/** What removing it does, in the order the user reads it. */
export function removalPoints(note: Pick<Note, 'accountId' | 'driveFileId'>): string[] {
  const inDrive = note.accountId !== null || note.driveFileId !== null
  return [
    'A anotação será removida do DrivePad.',
    inDrive
      ? 'A cópia sincronizada na pasta DrivePad do Google Drive também será removida (vai para a lixeira do Drive).'
      : 'Ela não tem cópia no Google Drive.',
    'O arquivo original no computador permanecerá intacto.',
  ]
}

/** The notice shown once it is removed (with Undo). */
export const REMOVED_DESCRIPTION = 'O arquivo original no computador não foi alterado.'
