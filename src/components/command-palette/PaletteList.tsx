import { useDeferredValue, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react'
import { ArrowLeft, Search } from 'lucide-react'
import { PaletteResults, type PaletteResultsProps } from '@/components/command-palette/PaletteResults'
import { Button } from '@/components/ui/button'
import { searchTerms } from '@/features/command-palette/match'
import { optionId, RESULTS_ID, type ListState, type PaletteItem, type PaletteSection } from '@/features/command-palette/paletteSections'

interface PaletteListProps extends Pick<PaletteResultsProps, 'isActive' | 'onActions'> {
  state: ListState
  onStateChange(state: ListState): void
  /** What to list. Keep it stable: it runs again when it changes. */
  build(query: string): PaletteSection[]
  /** The part of the query to highlight. */
  searched?(query: string): string
  label: string
  placeholder: string
  /** On a second step: goes to the previous one. */
  onBack?(): void
  /** When coming from another step. The first time, the window itself gives the focus. */
  autoFocus?: boolean
  /** Next to the field: what the search is restricted to. */
  badge?: string
  /** Between the field and the list. */
  heading?: ReactNode
  footer?(selected: PaletteItem | undefined): ReactNode
  onChoose(item: PaletteItem): void
}

const selectable = (item: PaletteItem) => item.type !== 'destination' || item.destination.error === null

/** A field and the list it filters, worked with the keyboard from the field. Every step of the palette that is a choice. */
export function PaletteList(props: PaletteListProps) {
  const { state, onStateChange, build, searched, label, placeholder, onBack, autoFocus, badge, heading, footer, isActive, onActions, onChoose } = props
  const { query, selectedKey } = state
  // Typing never waits for the results.
  const shownQuery = useDeferredValue(query)
  const sections = useMemo(() => build(shownQuery), [build, shownQuery])
  const terms = useMemo(() => searchTerms(searched ? searched(shownQuery) : shownQuery), [searched, shownQuery])
  const items = sections.flatMap((s) => s.items).filter(selectable)
  const selected = Math.max(0, items.findIndex((i) => i.key === selectedKey))
  const current = items.at(selected)
  const [focusOnMount] = useState(autoFocus)

  const onKeyDown = (e: KeyboardEvent) => {
    // Enter and the arrows may belong to an accent or word being composed.
    if (e.nativeEvent.isComposing) return
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const step = e.key === 'ArrowDown' ? 1 : -1
      if (items.length > 0) onStateChange({ query, selectedKey: items[(selected + step + items.length) % items.length].key })
      return
    }
    const modified = e.ctrlKey || e.metaKey || e.altKey || e.shiftKey
    const actions = e.key === 'Tab' && !modified && onActions
    if (e.key !== 'Enter' && !actions) return
    // Typed and confirmed before the list caught up: what counts is what was typed.
    const item = query === shownQuery ? current : build(query).flatMap((s) => s.items).find(selectable)
    if (actions) {
      if (item?.type !== 'note') return
      e.preventDefault()
      actions(item)
    } else {
      e.preventDefault()
      if (!e.repeat && item) onChoose(item)
    }
  }

  return (
    <div className="min-w-0">
      <div className="flex items-center gap-2.5 border-b px-3.5">
        {onBack ? (
          <Button type="button" variant="ghost" size="icon-sm" className="-ml-1.5 shrink-0 text-muted-foreground" aria-label="Voltar" onClick={onBack}>
            <ArrowLeft />
          </Button>
        ) : (
          <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        )}
        <input
          role="combobox"
          aria-expanded
          aria-autocomplete="list"
          aria-controls={RESULTS_ID}
          aria-activedescendant={current && optionId(current)}
          aria-label={label}
          placeholder={placeholder}
          autoFocus={focusOnMount}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          enterKeyHint="go"
          className="h-11 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground pointer-coarse:text-base"
          value={query}
          onKeyDown={onKeyDown}
          onChange={(e) => onStateChange({ query: e.target.value, selectedKey: null })}
        />
        {badge && (
          <span role="status" className="shrink-0 rounded-sm bg-accent px-1.5 py-0.5 text-xs text-muted-foreground">
            {badge}
          </span>
        )}
      </div>
      {heading}
      <PaletteResults
        sections={sections}
        terms={terms}
        selectedKey={current?.key ?? null}
        isActive={isActive}
        onSelect={(key) => key !== current?.key && onStateChange({ query, selectedKey: key })}
        onChoose={(item) => selectable(item) && onChoose(item)}
        onActions={onActions}
      />
      {footer?.(current)}
    </div>
  )
}

export function PaletteHints({ children }: { children: ReactNode }) {
  return (
    <p aria-hidden className="hidden gap-3 overflow-hidden border-t px-3.5 py-1.5 text-xs whitespace-nowrap text-muted-foreground sm:flex">
      {children}
    </p>
  )
}
