import { toast } from 'sonner'
import { saveToFile } from '@/features/files/saveFile'
import { reportStorageError } from '@/lib/reportStorageError'
import { browserFileAccess, sessionHandles, type FileAccess } from '@/services/files/fileAccess'
import { notesRepository } from '@/services/storage/notesRepository'

const KEPT = 'A anotação continua salva neste dispositivo.'

/**
 * Saves the stored note into its file and says how it went. `permission` is asked by the caller while the user's
 * key or click still counts. Nothing is said when there was nothing to write.
 */
export async function saveNoteToFile(noteId: string, permission: Promise<boolean>, download: () => void, force = false, access: FileAccess = browserFileAccess) {
  try {
    const note = await notesRepository.get(noteId)
    const link = note?.localFile
    const handle = sessionHandles.of(noteId)
    if (!note || note.deletedAt !== null || !link || !handle) return
    const name = link.name
    const result = await saveToFile(note, { notes: notesRepository, access, permission, force, handle })
    switch (result) {
      case 'saved':
        toast.success(`Salvo em ${name}.`)
        return
      case 'denied':
        toast.error(`O DrivePad não tem permissão para gravar em ${name}.`, { description: KEPT })
        return
      case 'missing':
        toast.error(`${name} não foi encontrado.`, {
          description: `Ele pode ter sido movido ou excluído. ${KEPT}`,
          action: { label: 'Baixar cópia', onClick: download },
        })
        return
      case 'changed': {
        toast.warning(`${name} foi alterado por outro programa.`, {
          description: `Salvar agora substituiria essas mudanças. ${KEPT}`,
          duration: 15000,
          action: { label: 'Substituir', onClick: () => void saveNoteToFile(noteId, access.canWrite(handle, true), download, true, access) },
        })
        return
      }
      case 'failed':
        toast.error(`Não foi possível gravar em ${name}.`, { description: `O arquivo pode estar bloqueado ou ser somente leitura. ${KEPT}` })
        return
    }
  } catch (error) {
    reportStorageError('Não foi possível salvar no arquivo.', error)
  }
}
