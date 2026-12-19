import { useState, type FormEvent } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'

interface ImageAltDialogProps {
  /** The description now; null: closed. */
  alt: string | null
  onClose(): void
  onApply(alt: string): void
}

/** The description of an image (its alternative text). Optional: an empty one is fine. */
export function ImageAltDialog({ alt, onClose, onApply }: ImageAltDialogProps) {
  return (
    <Dialog open={alt !== null} onOpenChange={(open) => !open && onClose()}>
      {/* Typing here is not for the app's shortcuts. */}
      <DialogContent className="sm:max-w-sm" onKeyDown={(e) => e.stopPropagation()} onCloseAutoFocus={(e) => e.preventDefault()}>
        {alt !== null && <AltForm alt={alt} onClose={onClose} onApply={onApply} />}
      </DialogContent>
    </Dialog>
  )
}

function AltForm({ alt, onClose, onApply }: { alt: string; onClose(): void; onApply(alt: string): void }) {
  const [text, setText] = useState(alt)
  const submit = (event: FormEvent) => {
    event.preventDefault()
    onApply(text)
  }
  return (
    <form onSubmit={submit} className="grid gap-4">
      <DialogHeader>
        <DialogTitle>Descrição da imagem</DialogTitle>
        <DialogDescription className="text-xs">Lida por leitores de tela e mostrada quando a imagem não pode ser exibida.</DialogDescription>
      </DialogHeader>
      {/* oxlint-disable-next-line jsx-a11y/no-autofocus */}
      <Input value={text} autoFocus aria-label="Descrição" placeholder="Opcional" onChange={(e) => setText(e.target.value)} />
      <DialogFooter className="gap-2">
        <Button type="button" variant="outline" onClick={onClose}>
          Cancelar
        </Button>
        <Button type="submit">Salvar</Button>
      </DialogFooter>
    </form>
  )
}
