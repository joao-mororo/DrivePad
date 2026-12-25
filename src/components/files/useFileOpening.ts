import { useEffect, useEffectEvent, useRef } from 'react'
import { toast } from 'sonner'
import { useWorkspace } from '@/app/providers/WorkspaceProvider'
import { openTextFiles, type OpenFilesResult } from '@/features/files/openFiles'
import { UNREADABLE_MESSAGE } from '@/features/files/textFiles'
import { reportStorageError } from '@/lib/reportStorageError'
import { browserFileAccess, pickTextFiles, receiveLaunchedFiles, sessionHandles, type FileSource } from '@/services/files/fileAccess'
import { notesRepository } from '@/services/storage/notesRepository'

/** "Abrir arquivo…" from the menus and the palette: whoever shows the workspace opens the picker. */
const pickerListeners = new Set<() => void>()
export const filePicker = {
  open() {
    for (const listener of [...pickerListeners]) listener()
  },
  subscribe(listener: () => void) {
    pickerListeners.add(listener)
    return () => void pickerListeners.delete(listener)
  },
}

function report({ opened, refused }: OpenFilesResult) {
  for (const file of opened) {
    if (file.how === 'diverged') {
      toast.warning(`${file.name} mudou fora do DrivePad, e a anotação dele também.`, {
        description: 'O arquivo abriu numa nova anotação; o texto que você tinha continua na anterior.',
        duration: 15000,
      })
    } else if (file.how === 'created' && file.apartFrom) {
      toast.info(`${file.name} abriu numa nova anotação.`, {
        description: 'Já havia uma anotação de um arquivo com esse nome, mas não foi possível confirmar que é o mesmo arquivo. Ela foi mantida como estava.',
        duration: 10000,
      })
    }
  }
  if (refused.length === 1) {
    toast.warning(`${refused[0].name} não foi aberto: ${UNREADABLE_MESSAGE[refused[0].reason]}.`)
  } else if (refused.length > 1) {
    toast.warning(`${refused.length} arquivos não foram abertos.`, {
      description: refused.map((f) => `${f.name}: ${UNREADABLE_MESSAGE[f.reason]}`).join('\n'),
    })
  }
}

/**
 * Opens the files of this device as notes: those the system opens with the installed app, and those picked with
 * "Abrir arquivo…". Both go the same way (`openTextFiles`). Mount it once, in the workspace.
 */
export function useFileOpening() {
  const ws = useWorkspace()
  const waiting = useRef<Promise<FileSource[]>[]>([])

  const open = useEffectEvent(async (sources: Promise<FileSource[]>) => {
    try {
      const files = await sources
      if (files.length === 0) return
      await ws.editorRef.current?.flush() // what was being typed is saved before another note opens
      const result = await openTextFiles(files, {
        notes: notesRepository,
        access: browserFileAccess,
        handles: sessionHandles,
      })
      report(result)
      const last = result.opened.at(-1)
      if (last) ws.openNote(last.noteId)
    } catch (error) {
      reportStorageError('Não foi possível abrir o arquivo.', error)
    }
  })

  // Files may come before the notes are loaded (the app is started by them): they wait for it.
  const take = useEffectEvent((sources: Promise<FileSource[]>) => {
    if (ws.ready) void open(sources)
    else waiting.current.push(sources)
  })
  useEffect(() => receiveLaunchedFiles((sources) => take(sources)), [])
  useEffect(() => {
    if (!ws.ready) return
    for (const sources of waiting.current.splice(0)) void open(sources)
  }, [ws.ready])

  // Called right in the click or key: the picker needs it.
  useEffect(() => filePicker.subscribe(() => take(pickTextFiles())), [])
}
