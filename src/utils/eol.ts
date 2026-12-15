/**
 * Editors (the textarea, CodeMirror) only work with `\n`. A document written
 * with Windows line breaks is edited as `\n` and stored back as `\r\n`, so
 * editing one line never rewrites all the others.
 */
export type Eol = '\n' | '\r\n'

/** `\r\n` only when every line break is one: mixed files are edited (and saved) with `\n`. */
export function detectEol(text: string): Eol {
  return text.includes('\r\n') && !/\r(?!\n)|(?<!\r)\n/.test(text) ? '\r\n' : '\n'
}

export const toEditorText = (stored: string) => (stored.includes('\r') ? stored.replace(/\r\n?/g, '\n') : stored)
export const toStoredText = (text: string, eol: Eol) => (eol === '\n' ? text : text.replace(/\n/g, eol))
