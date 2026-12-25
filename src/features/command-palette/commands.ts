import { ArrowLeftRight, CodeXml, Copy, FileInput, FilePlus2, FileText, FolderInput, FolderPlus, Pencil, RefreshCw, Settings, SquareArrowOutUpRight, SunMoon, Trash2, Type, type LucideIcon } from 'lucide-react'
import type { EditorMode } from '@/types/settings'
import { PREVIOUS_NOTE_KEYS, shortcut } from '@/utils/platform'

/**
 * What commands can see and do: always the app's own actions, never a second
 * version of them. They tell whether the thing was really done.
 */
export interface CommandContext {
  createNote(): Promise<boolean>
  /** Opens the file picker ("Abrir arquivo…"). */
  openFile(): Promise<boolean>
  /** There is one to go back to. */
  hasPreviousNote: boolean
  openPreviousNote(): Promise<boolean>
  /** Asks for the name. Never answers if the user gives up. */
  createFolder(): Promise<boolean>
  openSettings(): Promise<boolean>
  theme: 'light' | 'dark'
  setTheme(theme: 'light' | 'dark'): Promise<boolean>
  editorMode: EditorMode
  setEditorMode(mode: EditorMode): Promise<boolean>
  /** An account is connected (the same condition as in the File menu). */
  canSync: boolean
  syncNow(): Promise<boolean>
}

export type NoteAction = 'open' | 'new-tab' | 'rename' | 'duplicate' | 'move' | 'delete'

interface CommandInfo {
  id: string
  name: string
  description?: string
  icon: LucideIcon
  /** Other words that find it. */
  keywords: readonly string[]
  /** Heading it is listed under. */
  category: string
  shortcut?: string
  /** Absent = always listed. */
  available?(context: Pick<CommandContext, 'canSync' | 'hasPreviousNote'>): boolean
  /** For choices: whether it is the current one. */
  active?(context: CommandContext): boolean
}

export interface GeneralCommand extends CommandInfo {
  /** It is about the previous note: its name is shown. */
  ofPreviousNote?: true
  /** Only what was carried out (true) goes to the recent commands. */
  run(context: CommandContext): Promise<boolean>
}

/** Done to one note: the one picked in the results, or the open one. The palette asks for what is missing (name, place, confirmation). */
export interface NoteCommand extends CommandInfo {
  noteAction: NoteAction
}

export type AppCommand = GeneralCommand | NoteCommand
export const isNoteCommand = (command: AppCommand): command is NoteCommand => 'noteAction' in command

const ACTIONS = 'Ações'

const OF_NOTE = ['anotação', 'nota', 'arquivo']

export const NOTE_COMMANDS: readonly NoteCommand[] = [
  { id: 'note.new-tab', noteAction: 'new-tab', name: 'Abrir em nova aba', icon: SquareArrowOutUpRight, keywords: [...OF_NOTE, 'guia', 'janela', 'navegador'], category: ACTIONS },
  { id: 'note.rename', noteAction: 'rename', name: 'Renomear', icon: Pencil, keywords: [...OF_NOTE, 'nome', 'título'], category: ACTIONS },
  { id: 'note.duplicate', noteAction: 'duplicate', name: 'Duplicar', icon: Copy, keywords: [...OF_NOTE, 'copiar', 'cópia'], category: ACTIONS },
  { id: 'note.move', noteAction: 'move', name: 'Mover para…', icon: FolderInput, keywords: [...OF_NOTE, 'pasta'], category: ACTIONS },
  { id: 'note.delete', noteAction: 'delete', name: 'Excluir…', icon: Trash2, keywords: [...OF_NOTE, 'apagar', 'remover', 'lixeira'], category: ACTIONS },
]

/** Only among the actions of a note: everywhere else, choosing the note is what opens it. */
export const OPEN_NOTE: NoteCommand = { id: 'note.open', noteAction: 'open', name: 'Abrir', icon: FileText, keywords: OF_NOTE, category: ACTIONS }

/** To add a command, add it here. */
export const COMMANDS: readonly AppCommand[] = [
  {
    id: 'note.create',
    name: 'Nova anotação',
    icon: FilePlus2,
    keywords: ['criar', 'nota', 'arquivo'],
    category: ACTIONS,
    shortcut: shortcut('Mod', 'N'),
    run: (c) => c.createNote(),
  },
  {
    id: 'file.open',
    name: 'Abrir arquivo…',
    description: 'Do computador, como texto',
    icon: FileInput,
    keywords: ['arquivo', 'importar', 'local', 'computador', 'txt', 'md', 'json'],
    category: ACTIONS,
    run: (c) => c.openFile(),
  },
  {
    id: 'note.previous',
    name: 'Voltar à anotação anterior',
    icon: ArrowLeftRight,
    keywords: ['nota', 'alternar', 'trocar', 'última'],
    category: ACTIONS,
    shortcut: shortcut(...PREVIOUS_NOTE_KEYS),
    ofPreviousNote: true,
    available: (c) => c.hasPreviousNote,
    run: (c) => c.openPreviousNote(),
  },
  {
    id: 'folder.create',
    name: 'Nova pasta',
    icon: FolderPlus,
    keywords: ['criar', 'diretório'],
    category: ACTIONS,
    run: (c) => c.createFolder(),
  },
  {
    id: 'settings.open',
    name: 'Configurações',
    icon: Settings,
    keywords: ['abrir', 'preferências', 'opções', 'ajustes'],
    category: ACTIONS,
    shortcut: shortcut('Mod', ','),
    run: (c) => c.openSettings(),
  },
  {
    id: 'theme.toggle',
    name: 'Alternar tema',
    description: 'Claro ou escuro',
    icon: SunMoon,
    keywords: ['claro', 'escuro', 'dark', 'light', 'noturno', 'aparência'],
    category: ACTIONS,
    run: (c) => c.setTheme(c.theme === 'dark' ? 'light' : 'dark'),
  },
  {
    id: 'editor.visual',
    name: 'Modo visual',
    description: 'Texto já formatado',
    icon: Type,
    keywords: ['edição', 'editor', 'formatação', 'alternar'],
    category: ACTIONS,
    active: (c) => c.editorMode === 'visual',
    run: (c) => c.setEditorMode('visual'),
  },
  {
    id: 'editor.markdown',
    name: 'Modo Markdown',
    description: 'Markdown tradicional',
    icon: CodeXml,
    keywords: ['edição', 'editor', 'código', 'fonte', 'alternar'],
    category: ACTIONS,
    active: (c) => c.editorMode === 'markdown',
    run: (c) => c.setEditorMode('markdown'),
  },
  {
    id: 'sync.now',
    name: 'Sincronizar agora',
    icon: RefreshCw,
    keywords: ['google', 'drive', 'enviar', 'atualizar'],
    category: ACTIONS,
    available: (c) => c.canSync,
    run: (c) => c.syncNow(),
  },
  ...NOTE_COMMANDS,
]
