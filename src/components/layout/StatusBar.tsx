import { DEFAULT_SETTINGS } from '@/types/settings'

export interface CaretInfo {
  line: number
  column: number
  length: number
}

const nf = new Intl.NumberFormat('pt-BR')

export function StatusBar({ caret, fontSize, wordWrap }: { caret: CaretInfo; fontSize: number; wordWrap: boolean }) {
  const zoom = Math.round((fontSize / DEFAULT_SETTINGS.preferences.fontSize) * 100)
  return (
    <footer className="flex h-7 shrink-0 items-center gap-4 border-t bg-chrome px-4 text-xs text-muted-foreground tabular-nums select-none">
      <span>
        Ln {nf.format(caret.line)}, Col {nf.format(caret.column)}
      </span>
      <span>{nf.format(caret.length)} caracteres</span>
      <span className="ml-auto hidden sm:inline">{zoom}%</span>
      <span className="hidden sm:inline">{wordWrap ? 'Quebra automática' : 'Sem quebra'}</span>
      <span>UTF-8</span>
    </footer>
  )
}
