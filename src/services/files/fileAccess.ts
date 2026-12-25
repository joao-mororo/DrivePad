import { TEXT_FILE_ACCEPT, TEXT_FILE_TYPES } from '@/features/files/textFiles'

/**
 * The files of this device, through the browser. Where there are handles (Chromium: the system's "Open with",
 * the file picker), DrivePad can know a file again and save back into it; elsewhere only a copy of its text is
 * read. Nothing in a file is ever run or shown as a page: it is only text.
 */

/** A file to open: its content (null when it could not be read), and the handle when the browser gives one. */
export interface FileSource {
  name: string
  file: File | null
  handle?: FileSystemFileHandle
}

export interface FileAccess {
  /** Whether `fresh` (just given by the browser) is the file `kept` (read back from the database) was. */
  sameEntry(fresh: FileSystemFileHandle, kept: FileSystemFileHandle): Promise<boolean>
  read(handle: FileSystemFileHandle): Promise<File>
  write(handle: FileSystemFileHandle, text: string): Promise<void>
  /** Whether DrivePad may write into the file. With `ask`, the browser may ask the user (needs a click or a key). */
  canWrite(handle: FileSystemFileHandle, ask: boolean): Promise<boolean>
}

/**
 * What a handle does that asks the user nothing must not take forever: a handle read back from the database can
 * wait on the browser's permissions indefinitely (seen in automated Chromium), and DrivePad must not wait with it.
 */
export const FILE_TIMEOUT_MS = 5000
function inTime<T>(work: Promise<T>, ms = FILE_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DOMException('The file did not answer in time.', 'TimeoutError')), ms)
  })
  return Promise.race([work, late]).finally(() => clearTimeout(timer))
}

export const browserFileAccess: FileAccess = {
  // Asked of the fresh one: a kept handle is what may hang.
  sameEntry: (fresh, kept) => inTime(fresh.isSameEntry(kept)),
  read: (handle) => inTime(handle.getFile()),
  async write(handle, text) {
    const stream = await inTime(handle.createWritable())
    try {
      // UTF-8, as read; a leading U+FEFF becomes the file's BOM again.
      await stream.write(new Blob([text], { type: 'text/plain;charset=utf-8' }))
      await stream.close()
    } catch (error) {
      await stream.abort().catch(() => {})
      throw error
    }
  },
  async canWrite(handle, ask) {
    const mode = { mode: 'readwrite' } as const
    // Browsers without permissions on handles already grant what they give.
    if (!handle.queryPermission) return true
    if ((await inTime(handle.queryPermission(mode))) === 'granted') return true
    // Waits for the user's answer, however long it takes.
    return ask && !!handle.requestPermission && (await handle.requestPermission(mode)) === 'granted'
  },
}

/**
 * The handle each note's file was given with in this page: the one to write with, rather than the copy kept in the
 * database (which the browser may have to restore first). Gone on reload, when the kept one is all there is.
 */
const givenHandles = new Map<string, FileSystemFileHandle>()
export const sessionHandles = {
  remember: (noteId: string, handle: FileSystemFileHandle) => void givenHandles.set(noteId, handle),
  of: (noteId: string): FileSystemFileHandle | undefined => givenHandles.get(noteId),
  forget: (noteId: string) => void givenHandles.delete(noteId),
}

/** Gone, moved or locked since it was chosen: told as unreadable, and the others still open. */
const sourcesOf = (handles: readonly FileSystemFileHandle[]): Promise<FileSource[]> =>
  Promise.all(handles.map(async (handle) => ({ name: handle.name, file: await handle.getFile().catch(() => null), handle })))

/**
 * Lets the user choose files. With handles where the browser has the picker for them, so that saving goes back
 * into the files; elsewhere through a plain file input. Empty when the user gives up. Call it from a click or a key.
 */
export async function pickTextFiles(): Promise<FileSource[]> {
  if (window.showOpenFilePicker) {
    try {
      const handles = await window.showOpenFilePicker({
        multiple: true,
        types: [{ description: 'Arquivos de texto', accept: TEXT_FILE_TYPES }],
      })
      return await sourcesOf(handles)
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return []
      // Not allowed here (a frame, a policy): the plain input still works.
    }
  }
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.multiple = true
    input.accept = TEXT_FILE_ACCEPT
    input.addEventListener('change', () => resolve([...(input.files ?? [])].map((file) => ({ name: file.name, file }))), { once: true })
    input.addEventListener('cancel', () => resolve([]), { once: true })
    input.click()
  })
}

/**
 * Files the system opened with the installed app ("Abrir com", double click, the context menu), from the moment
 * the app starts: the browser keeps them until someone takes them, and so does this until the app is ready.
 */
let waiting: FileSystemFileHandle[][] = []
let receiver: ((handles: FileSystemFileHandle[]) => void) | null = null

export function listenForLaunchedFiles(queue: LaunchQueue | undefined = window.launchQueue) {
  queue?.setConsumer((params) => {
    const handles = params.files.filter((h): h is FileSystemFileHandle => h.kind === 'file')
    if (handles.length === 0) return // the app opened by itself, not with files
    if (receiver) receiver(handles)
    else waiting.push(handles)
  })
}

/** Receives the launched files, those that came before included. Returns how to stop. */
export function receiveLaunchedFiles(onFiles: (sources: Promise<FileSource[]>) => void): () => void {
  const take = (handles: FileSystemFileHandle[]) => onFiles(sourcesOf(handles))
  receiver = take
  const before = waiting
  waiting = []
  for (const handles of before) take(handles)
  return () => {
    if (receiver === take) receiver = null
  }
}
