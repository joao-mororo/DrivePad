/**
 * Browser APIs not in TypeScript's DOM library yet: the File Handling API (files the system opens with the installed
 * app) and the parts of the File System Access API DrivePad uses. Chromium only; always checked before use.
 * https://wicg.github.io/manifest-incubations/#launchqueue-interface
 * https://wicg.github.io/file-system-access/
 */

interface LaunchParams {
  readonly targetURL?: string
  readonly files: readonly FileSystemHandle[]
}

interface LaunchQueue {
  setConsumer(consumer: (params: LaunchParams) => void): void
}

interface FileSystemHandlePermissionDescriptor {
  mode?: 'read' | 'readwrite'
}

interface FileSystemHandle {
  queryPermission?(descriptor?: FileSystemHandlePermissionDescriptor): Promise<PermissionState>
  requestPermission?(descriptor?: FileSystemHandlePermissionDescriptor): Promise<PermissionState>
}

interface OpenFilePickerOptions {
  multiple?: boolean
  excludeAcceptAllOption?: boolean
  types?: { description?: string; accept: Record<string, string[]> }[]
}

interface Window {
  readonly launchQueue?: LaunchQueue
  showOpenFilePicker?(options?: OpenFilePickerOptions): Promise<FileSystemFileHandle[]>
}
