// No imports: also read by vite.config.ts, for the manifest's `file_handlers`.

/**
 * The kinds of file offered to the system ("Open with") and to the file picker. The extension only chooses what
 * is offered: what is opened is decided by the content (`readText`).
 */
export const TEXT_FILE_TYPES: Record<string, string[]> = {
  'text/plain': ['.txt', '.text', '.log', '.ini', '.cfg', '.conf', '.toml', '.env', '.properties', '.srt', '.vtt', '.ts', '.tsx', '.sql', '.sh'],
  'text/markdown': ['.md', '.markdown'],
  'application/json': ['.json', '.jsonc', '.webmanifest'],
  'text/html': ['.html', '.htm'],
  'text/css': ['.css', '.scss', '.less'],
  'text/javascript': ['.js', '.mjs', '.cjs', '.jsx'],
  'text/xml': ['.xml'],
  'text/csv': ['.csv'],
  'text/tab-separated-values': ['.tsv'],
  'application/yaml': ['.yaml', '.yml'],
}
