import { useEffect, useRef, useState, type RefObject } from 'react'
import { ArrowDown, ArrowUp, CaseSensitive, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { revealRange } from '@/lib/editorCommands'
import { cn } from '@/lib/utils'
import { findOccurrence } from '@/utils/text'

interface FindBarProps {
  textareaRef: RefObject<HTMLTextAreaElement | null>
  onClose(): void
}

function countMatches(text: string, query: string, matchCase: boolean): number {
  if (!query) return 0
  const haystack = matchCase ? text : text.toLocaleLowerCase()
  const needle = matchCase ? query : query.toLocaleLowerCase()
  let count = 0
  for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + needle.length)) count++
  return count
}

export function FindBar({ textareaRef, onClose }: FindBarProps) {
  const inputRef = useRef<HTMLInputElement>(null)
  // Seed with the current single-line selection, like Notepad. The initializer runs once, at mount.
  // oxlint-disable-next-line react/refs
  const [query, setQuery] = useState(() => {
    const textarea = textareaRef.current
    if (!textarea) return ''
    const selected = textarea.value.slice(textarea.selectionStart, textarea.selectionEnd)
    return selected.includes('\n') ? '' : selected
  })
  const [matchCase, setMatchCase] = useState(false)
  const [notFound, setNotFound] = useState(false)
  const [total, setTotal] = useState(0)

  // Recount when the query changes or the text is edited.
  useEffect(() => {
    const textarea = textareaRef.current
    if (!textarea) return
    const recount = () => setTotal(countMatches(textarea.value, query, matchCase))
    recount()
    textarea.addEventListener('input', recount)
    return () => textarea.removeEventListener('input', recount)
  }, [textareaRef, query, matchCase])

  useEffect(() => {
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [])

  const find = (direction: 'next' | 'previous') => {
    const textarea = textareaRef.current
    if (!textarea || !query) return
    const from = direction === 'next' ? textarea.selectionEnd : textarea.selectionStart
    const index = findOccurrence(textarea.value, query, from, direction, matchCase)
    setNotFound(index === -1)
    if (index !== -1) revealRange(textarea, index, index + query.length)
  }

  const close = () => {
    onClose()
    textareaRef.current?.focus()
  }

  return (
    <div
      role="search"
      className="flex items-center gap-1 border-b bg-chrome px-2 py-1.5"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault()
          close()
        }
      }}
    >
      <Input
        ref={inputRef}
        value={query}
        aria-label="Localizar"
        placeholder="Localizar"
        aria-invalid={notFound || undefined}
        className="h-7 max-w-64 bg-background text-sm"
        onChange={(e) => {
          setQuery(e.target.value)
          setNotFound(false)
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            find(e.shiftKey ? 'previous' : 'next')
          }
        }}
      />
      <span className="min-w-16 px-1 text-xs text-muted-foreground tabular-nums" aria-live="polite">
        {query ? (total === 0 ? 'Nenhum' : `${total} resultado${total > 1 ? 's' : ''}`) : ''}
      </span>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Diferenciar maiúsculas e minúsculas"
        aria-pressed={matchCase}
        className={cn(matchCase && 'bg-accent')}
        onClick={() => setMatchCase((v) => !v)}
      >
        <CaseSensitive />
      </Button>
      <Button variant="ghost" size="icon-sm" aria-label="Anterior (Shift+Enter)" onClick={() => find('previous')}>
        <ArrowUp />
      </Button>
      <Button variant="ghost" size="icon-sm" aria-label="Próximo (Enter)" onClick={() => find('next')}>
        <ArrowDown />
      </Button>
      <Button variant="ghost" size="icon-sm" aria-label="Fechar (Esc)" className="ml-auto" onClick={close}>
        <X />
      </Button>
    </div>
  )
}
