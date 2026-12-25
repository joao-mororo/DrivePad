import type { CaretInfo } from '@/editor/surface'
import { DEFAULT_SETTINGS } from '@/types/settings'

const nf = new Intl.NumberFormat('pt-BR')

/** The file of this device the note was opened from: whether "Salvar" writes into it, and whether it is behind. */
export interface StatusFile {
  name: string
  writable: boolean
  unsaved: boolean
}

function FileStatus({ file }: { file: StatusFile }) {
  const [label, hint] = !file.writable
    ? [`Cópia de ${file.name}`, 'O DrivePad só grava no arquivo quando ele é aberto nesta janela, em navegadores que permitem. Abra o arquivo de novo (Abrir com, ou Arquivo › Abrir arquivo…) para salvar nele, ou use Arquivo › Baixar arquivo.']
    : file.unsaved
      ? [`${file.name} · alterações não salvas no arquivo`, 'Salvar (Ctrl+S) grava no arquivo do computador.']
      : [file.name, 'Aberto do computador. Salvar (Ctrl+S) grava no arquivo.']
  return (
    <span className={file.writable && file.unsaved ? 'max-w-[45%] truncate text-foreground' : 'max-w-[45%] truncate'} title={hint}>
      {label}
    </span>
  )
}

export function StatusBar({ caret, words, fontSize, wordWrap, file }: { caret: CaretInfo; words: number; fontSize: number; wordWrap: boolean; file?: StatusFile | null }) {
  const zoom = Math.round((fontSize / DEFAULT_SETTINGS.preferences.fontSize) * 100)
  return (
    <footer className="flex h-7 shrink-0 items-center gap-4 border-t bg-chrome px-4 text-xs text-muted-foreground tabular-nums select-none">
      <span>
        Ln {nf.format(caret.line)}, Col {nf.format(caret.column)}
      </span>
      <span>{nf.format(caret.length)} caracteres</span>
      <span>
        {nf.format(words)} {words === 1 ? 'palavra' : 'palavras'}
      </span>
      {file && <FileStatus file={file} />}
      <span className="ml-auto hidden sm:inline">{zoom}%</span>
      <span className="hidden sm:inline">{wordWrap ? 'Quebra automática' : 'Sem quebra'}</span>
      <span>UTF-8</span>
    </footer>
  )
}
