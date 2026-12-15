import { useState, type FormEvent } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import type { LinkTarget } from '@/editor/visual/format'
import { normalizeLink, safeImage } from '@/editor/visual/links'

interface LinkDialogProps {
  target: LinkTarget | null
  onClose(): void
  /** `url: null` removes the link, keeping its text. */
  onApply(text: string, url: string | null): void
}

export function LinkDialog({ target, onClose, onApply }: LinkDialogProps) {
  return (
    <Dialog open={target !== null} onOpenChange={(open) => !open && onClose()}>
      {/* Typing here is not for the app's shortcuts. */}
      <DialogContent className="sm:max-w-sm" onKeyDown={(e) => e.stopPropagation()} onCloseAutoFocus={(e) => e.preventDefault()}>
        {target && <LinkForm key={`${target.from}-${target.to}`} target={target} onClose={onClose} onApply={onApply} />}
      </DialogContent>
    </Dialog>
  )
}

function LinkForm({ target, onClose, onApply }: LinkDialogProps & { target: LinkTarget }) {
  const image = target.kind === 'image'
  const [text, setText] = useState(target.text)
  const [url, setUrl] = useState(target.url)
  const [error, setError] = useState<string | null>(null)

  const submit = (event: FormEvent) => {
    event.preventDefault()
    // An address already in the document is kept as written when only the text changes.
    const address = target.existing && url === target.url ? url : image ? safeImage(url) : normalizeLink(url)
    if (address) onApply(text, address)
    else setError(image ? 'Use um endereço que comece com https://.' : 'Use um endereço da web, de e-mail ou de telefone.')
  }

  return (
    <form onSubmit={submit} className="grid gap-4">
      <DialogHeader>
        <DialogTitle>{image ? 'Editar imagem' : target.existing ? 'Editar link' : 'Adicionar link'}</DialogTitle>
        <DialogDescription className="sr-only">Texto e endereço.</DialogDescription>
      </DialogHeader>
      <div className="grid gap-3">
        <label className="grid gap-1 text-xs text-muted-foreground">
          {image ? 'Descrição' : 'Texto'}
          <Input value={text} autoFocus={!target.existing && !text} onChange={(e) => setText(e.target.value)} className="text-foreground" />
        </label>
        <label className="grid gap-1 text-xs text-muted-foreground">
          Endereço
          <Input
            value={url}
            autoFocus={target.existing || !!text}
            inputMode="url"
            autoCapitalize="off"
            spellCheck={false}
            placeholder="https://"
            aria-invalid={!!error || undefined}
            aria-describedby={error ? 'link-error' : undefined}
            onChange={(e) => {
              setUrl(e.target.value)
              setError(null)
            }}
            className="text-foreground"
          />
        </label>
        {error && (
          <p id="link-error" role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}
      </div>
      <DialogFooter className="gap-2">
        {target.existing && !image && (
          <Button type="button" variant="ghost" className="sm:mr-auto" onClick={() => onApply(target.text, null)}>
            Remover link
          </Button>
        )}
        <Button type="button" variant="outline" onClick={onClose}>
          Cancelar
        </Button>
        <Button type="submit">{target.existing ? 'Salvar' : 'Adicionar'}</Button>
      </DialogFooter>
    </form>
  )
}
