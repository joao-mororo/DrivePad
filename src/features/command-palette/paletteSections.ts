import { folderIdOf, folderPath, notePath, withDepth } from '@/features/folders/folderRules'
import { normalize, searchableContent } from '@/features/notes/searchNotes'
import type { Folder } from '@/types/folder'
import type { Note } from '@/types/note'
import type { MoveDestination } from '@/features/folders/moveDestinations'
import { isNoteCommand, type AppCommand } from './commands'
import { compareMatches, matchFields, searchTerms, type Match } from './match'
import { snippetOf } from './snippet'

export type PaletteItem =
  | { key: string; type: 'note'; note: Note; name: string; path: string; snippet: string | null; recent: boolean }
  | { key: string; type: 'folder'; folder: Folder; path: string | null }
  /** `detail`: instead of the command's description. */
  | { key: string; type: 'command'; command: AppCommand; detail?: string; recent?: boolean }
  | { key: string; type: 'destination'; destination: MoveDestination; path: string | null }

/** What the search is restricted to, by its first character. */
export type SearchMode = 'all' | 'commands' | 'notes' | 'folders'
const PREFIXES: Readonly<Record<string, SearchMode>> = { '>': 'commands', '@': 'notes', '#': 'folders' }

/** The prefix is not part of what is searched for. */
export function parseQuery(query: string): { mode: SearchMode; text: string } {
  const typed = query.trimStart()
  const mode = PREFIXES[typed.charAt(0)]
  return mode ? { mode, text: typed.slice(1) } : { mode: 'all', text: query }
}

export interface PaletteSection {
  title: string
  items: PaletteItem[]
}

export interface ListState {
  query: string
  /** By key, not by position: the list may change while it is open (sync). Null = the first one. */
  selectedKey: string | null
}
export const EMPTY_LIST: ListState = { query: '', selectedKey: null }

/** Element IDs, which the field and the list share. */
export const RESULTS_ID = 'command-palette-results'
export const optionId = (item: PaletteItem) => `cp-${item.key}`

export interface PaletteData {
  /** Most recently edited first. */
  notes: readonly Note[]
  folders: ReadonlyMap<string, Folder>
  commands: readonly AppCommand[]
  /** Last opened first. Notes that no longer exist are skipped. */
  recentIds: readonly string[]
  /** Last carried out first. */
  recentCommandIds: readonly string[]
  /** The open note, which note commands are about when no other was picked. */
  activeNote: Note | null
  /** The one open before it. */
  previousNote: Note | null
  nameOf(note: Note): string
}

const RECENT_SHOWN = 6
const NOTES_SHOWN = 5
const NOTES_FOUND_MAX = 30
const FOLDERS_FOUND_MAX = 8
/** Next to the recent notes, which matter more. With `>` all of them are shown. */
const RECENT_COMMANDS_SHOWN = 3
/** With a prefix there is only one kind of result: room for more. */
const ONLY_KIND_MAX = 30
const SNIPPET_LENGTH = 120

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim()

/**
 * Builds what the palette lists. Works only on what the app already has in
 * memory. The normalized text of each note is kept between searches and redone
 * only if the note changes: typing in the palette just looks for text in it.
 */
export function createPaletteSearch() {
  const cache = new Map<string, { source: string; format: Note['format']; text: string }>()

  function contentOf(note: Note): string {
    const cached = cache.get(note.id)
    if (cached?.source === note.content && cached.format === note.format) return cached.text
    const text = normalize(searchableContent(note))
    cache.set(note.id, { source: note.content, format: note.format, text })
    return text
  }

  function noteItem(note: Note, data: PaletteData, snippet: string | null, recent = false): PaletteItem {
    return { key: `${recent ? 'recent' : 'note'}:${note.id}`, type: 'note', note, name: data.nameOf(note), path: notePath(data.folders, note), snippet, recent }
  }

  function commandItem(command: AppCommand, data: PaletteData, recent = false): PaletteItem {
    const about = isNoteCommand(command) ? data.activeNote : command.ofPreviousNote ? data.previousNote : null
    const detail = about ? data.nameOf(about) : undefined
    return { key: `${recent ? 'recent-command' : 'command'}:${command.id}`, type: 'command', command, detail, recent }
  }

  function folderItem(folder: Folder, data: PaletteData): PaletteItem {
    return { key: `folder:${folder.id}`, type: 'folder', folder, path: folder.parentId === null ? null : folderPath(data.folders, folder.parentId) }
  }

  function byCategory(commands: readonly AppCommand[], data: PaletteData): PaletteSection[] {
    const sections = new Map<string, PaletteItem[]>()
    for (const command of commands) {
      const items = sections.get(command.category) ?? []
      sections.set(command.category, items)
      items.push(commandItem(command, data))
    }
    return [...sections].map(([title, items]) => ({ title, items }))
  }

  /** The recent ones first, and then only the others. */
  function initialCommands(data: PaletteData, only: boolean): PaletteSection[] {
    const recent = data.recentCommandIds.flatMap((id) => data.commands.find((c) => c.id === id) ?? []).slice(0, only ? undefined : RECENT_COMMANDS_SHOWN)
    // What is done to a note is offered with the note itself; here, it waits to be looked for.
    const others = data.commands.filter((c) => !recent.includes(c) && (only || !isNoteCommand(c)))
    return [{ title: 'Comandos recentes', items: recent.map((c) => commandItem(c, data, true)) }, ...byCategory(others, data)]
  }

  function initial(data: PaletteData, mode: SearchMode): PaletteSection[] {
    if (mode === 'commands') return initialCommands(data, true)
    if (mode === 'folders') return [{ title: 'Pastas', items: withDepth([...data.folders.values()]).slice(0, ONLY_KIND_MAX).map(({ folder }) => folderItem(folder, data)) }]

    const byId = new Map(data.notes.map((n) => [n.id, n]))
    const recent = data.recentIds.flatMap((id) => byId.get(id) ?? []).slice(0, RECENT_SHOWN)
    const listed = new Set(recent)
    const others = data.notes.filter((n) => !listed.has(n)).slice(0, mode === 'notes' ? ONLY_KIND_MAX : NOTES_SHOWN)
    return [
      { title: 'Recentes', items: recent.map((n) => noteItem(n, data, null, true)) },
      { title: 'Anotações', items: others.map((n) => noteItem(n, data, oneLine(searchableContent(n).slice(0, SNIPPET_LENGTH * 2)).slice(0, SNIPPET_LENGTH) || null)) },
      ...(mode === 'all' ? initialCommands(data, false) : []),
    ]
  }

  function find(terms: readonly string[], data: PaletteData, mode: SearchMode): PaletteSection[] {
    const wanted = <T>(kind: SearchMode, items: readonly T[]) => (mode === 'all' || mode === kind ? items : [])
    const paths = new Map<string | null, string>([[null, '']])
    const pathOf = (id: string | null) => {
      let path = paths.get(id)
      if (path === undefined) paths.set(id, (path = data.folders.has(id!) ? normalize(folderPath(data.folders, id)) : ''))
      return path
    }

    const fieldsOf = (note: Note) => {
      const name = data.nameOf(note)
      return {
        // Also by the stored title, which may have an extension that is not shown.
        name: normalize(name === note.title ? name : `${name} ${note.title}`),
        folder: pathOf(folderIdOf(note)),
        content: () => contentOf(note),
      }
    }
    const notes = ranked(wanted('notes', data.notes), (note) => matchFields(terms, fieldsOf(note))).slice(0, NOTES_FOUND_MAX)
    /** Only when the content is why it was found: what is already in the name or folder needs no explanation. */
    const pieceOf = (note: Note) => {
      const { name, folder, content } = fieldsOf(note)
      return snippetOf({ ...note, content: searchableContent(note) }, content(), terms, new Set(terms.filter((t) => !name.includes(t) && !folder.includes(t) && content().includes(t))))
    }

    const folders = ranked(wanted('folders', [...data.folders.values()]), (folder) => {
      const fields = { name: normalize(folder.name), folder: pathOf(folder.parentId) }
      // Something in its own name: otherwise every subfolder would come along.
      return terms.some((t) => matchFields([t], { ...fields, folder: '' })) ? matchFields(terms, fields) : null
    }).slice(0, mode === 'folders' ? ONLY_KIND_MAX : FOLDERS_FOUND_MAX)

    const commands = ranked(wanted('commands', data.commands), (c) => matchFields(terms, { name: normalize(c.name), folder: normalize(c.keywords.join(' ')) }))

    // Notes come first, unless something else matches better by name.
    const best = (found: { match: Match }[]) => found[0]?.match.tier ?? Infinity
    return [
      {
        best: best(notes),
        sections: [{ title: 'Anotações', items: notes.map(({ item }) => noteItem(item, data, pieceOf(item))) }],
      },
      {
        best: best(folders),
        sections: [{ title: 'Pastas', items: folders.map(({ item }) => folderItem(item, data)) }],
      },
      { best: best(commands), sections: byCategory(commands.map(({ item }) => item), data) },
    ]
      .sort((a, b) => (a.best === b.best ? 0 : a.best - b.best))
      .flatMap((group) => group.sections)
  }

  return {
    /** Only sections with something in them. */
    sections(query: string, data: PaletteData): PaletteSection[] {
      const { mode, text } = parseQuery(query)
      const terms = searchTerms(text)
      return (terms.length === 0 ? initial(data, mode) : find(terms, data, mode)).filter((s) => s.items.length > 0)
    },
  }
}

export type PaletteSearch = ReturnType<typeof createPaletteSearch>

/** Matches only, best first; ties keep the given order. */
function ranked<T>(items: readonly T[], match: (item: T) => Match | null): { item: T; match: Match }[] {
  const found: { item: T; match: Match }[] = []
  for (const item of items) {
    const result = match(item)
    if (result) found.push({ item, match: result })
  }
  return found.sort((a, b) => compareMatches(a.match, b.match))
}

/** The actions of one note. */
export function noteActionSections(query: string, commands: readonly AppCommand[]): PaletteSection[] {
  const terms = searchTerms(query)
  const items = ranked(commands, (c) => matchFields(terms, { name: normalize(c.name), folder: normalize(c.keywords.join(' ')) }))
  return items.length === 0 ? [] : [{ title: 'Ações', items: items.map(({ item }) => ({ key: `command:${item.id}`, type: 'command', command: item })) }]
}

/** Where a note can go: the hierarchy as it is or, when searching, the best matches with their paths. */
export function destinationSections(query: string, destinations: readonly MoveDestination[], folders: ReadonlyMap<string, Folder>): PaletteSection[] {
  const terms = searchTerms(query)
  const parentPath = ({ id }: MoveDestination) => {
    const parentId = id === null ? null : (folders.get(id)?.parentId ?? null)
    return parentId === null ? null : folderPath(folders, parentId)
  }
  const item = (destination: MoveDestination): PaletteItem => ({
    key: `to:${destination.id ?? ''}`,
    type: 'destination',
    destination: terms.length > 0 ? { ...destination, depth: 0 } : destination,
    path: terms.length > 0 ? parentPath(destination) : null,
  })
  const items = ranked(destinations, (d) => matchFields(terms, { name: normalize(d.name), folder: normalize(parentPath(d) ?? '') })).map((found) => item(found.item))
  return items.length === 0 ? [] : [{ title: 'Pastas', items }]
}
