import { css } from '@codemirror/lang-css'
import { html } from '@codemirror/lang-html'
import { javascript } from '@codemirror/lang-javascript'
import { markdown } from '@codemirror/lang-markdown'
import { HighlightStyle, LanguageDescription, LanguageSupport, StreamLanguage, syntaxHighlighting } from '@codemirror/language'
import type { Extension } from '@codemirror/state'
import { tags as t } from '@lezer/highlight'
import { GFM } from '@lezer/markdown'

/** Languages highlighted in code blocks. The extra ones are only loaded when a document uses them. */
const codeLanguages = [
  // Already part of the Markdown package (HTML, with its scripts and styles).
  LanguageDescription.of({
    name: 'javascript',
    alias: ['js', 'jsx', 'ts', 'tsx', 'typescript', 'node'],
    support: javascript({ jsx: true, typescript: true }),
  }),
  LanguageDescription.of({ name: 'html', alias: ['xml', 'svg'], support: html() }),
  LanguageDescription.of({ name: 'css', alias: ['scss'], support: css() }),
  LanguageDescription.of({ name: 'json', load: () => import('@codemirror/lang-json').then((m) => m.json()) }),
  LanguageDescription.of({ name: 'python', alias: ['py'], load: () => import('@codemirror/lang-python').then((m) => m.python()) }),
  LanguageDescription.of({
    name: 'shell',
    alias: ['sh', 'bash', 'zsh', 'console'],
    load: () => import('@codemirror/legacy-modes/mode/shell').then((m) => new LanguageSupport(StreamLanguage.define(m.shell))),
  }),
  LanguageDescription.of({
    name: 'sql',
    load: () => import('@codemirror/legacy-modes/mode/sql').then((m) => new LanguageSupport(StreamLanguage.define(m.standardSQL))),
  }),
]

const codeColors = HighlightStyle.define([
  { tag: [t.keyword, t.operatorKeyword, t.modifier], color: 'var(--code-keyword)' },
  { tag: [t.string, t.special(t.string), t.regexp], color: 'var(--code-string)' },
  { tag: [t.number, t.bool, t.null, t.atom], color: 'var(--code-number)' },
  { tag: [t.comment], color: 'var(--muted-foreground)', fontStyle: 'italic' },
  { tag: [t.function(t.variableName), t.definition(t.variableName), t.propertyName, t.tagName], color: 'var(--code-name)' },
])

/** CommonMark plus GitHub's tables, task lists, strikethrough and bare links. */
export const markdownLanguageSupport: Extension = [
  markdown({ extensions: [GFM], codeLanguages, completeHTMLTags: false, addKeymap: false }),
  syntaxHighlighting(codeColors),
]
