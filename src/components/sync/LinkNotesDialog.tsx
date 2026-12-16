import { useEffect, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { toast } from 'sonner'
import { useWorkspace } from '@/app/providers/WorkspaceProvider'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useGoogleAccount } from '@/features/authentication/useGoogleAccount'
import { useStoredAccount } from '@/features/sync/useSync'
import { accountsRepository } from '@/services/storage/accountsRepository'
import { notesRepository } from '@/services/storage/notesRepository'
import { formatRelative } from '@/utils/date'

/**
 * First connection of an account: the user picks which local-only notes go to
 * it. Nothing is pre-selected and nothing is linked without a choice
 * (docs/ARCHITECTURE.md §8.1). Shown once per account.
 */
export function LinkNotesDialog() {
  const { nameOf } = useWorkspace()
  const { state } = useGoogleAccount()
  const connected = state.status === 'connected' ? state.account : null
  const stored = useStoredAccount(connected?.accountId ?? null)
  const storedMatches = stored?.accountId === connected?.accountId
  const accountId = connected?.accountId ?? null
  // Keyed by account: a result computed before the connection must never count as "nothing to link".
  const result = useLiveQuery(
    async () => (accountId ? { accountId, notes: await notesRepository.listUnlinked() } : null),
    [accountId],
  )
  const unlinked = result && result.accountId === accountId ? result.notes : undefined
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)

  const undecided = !!connected && storedMatches && stored?.linkDecisionAt === null
  const open = undecided && !!unlinked && unlinked.length > 0

  // Nothing to choose from: the decision is trivially made.
  useEffect(() => {
    if (connected && undecided && unlinked && unlinked.length === 0) void accountsRepository.recordLinkDecision(connected.accountId)
  }, [undecided, unlinked, connected])

  if (!connected) return null

  const decide = async (ids: string[]) => {
    setBusy(true)
    try {
      const linked = ids.length > 0 ? await notesRepository.linkToAccount(ids, connected.accountId) : 0
      await accountsRepository.recordLinkDecision(connected.accountId)
      if (linked > 0) toast.success(`${linked} ${linked === 1 ? 'anotação será sincronizada' : 'anotações serão sincronizadas'} com ${connected.email}.`)
      setSelected(new Set())
    } catch (error) {
      console.error('Linking failed', error)
      toast.error('Não foi possível vincular as anotações.')
    } finally {
      setBusy(false)
    }
  }

  const toggle = (id: string, on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })

  return (
    // Not dismissible by Esc or clicking outside: the choice must be explicit.
    <Dialog open={open} onOpenChange={() => {}}>
      <DialogContent className="sm:max-w-md" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>Sincronizar anotações existentes?</DialogTitle>
          <DialogDescription>
            Estas anotações estão só neste dispositivo. Escolha quais devem ir para a pasta DrivePad de{' '}
            <strong className="font-medium">{connected.email}</strong>. As outras continuam apenas aqui; você pode
            vinculá-las depois pelo menu de cada anotação. As pastas em que elas estão vão junto.
          </DialogDescription>
        </DialogHeader>

        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span>
            {selected.size} de {unlinked?.length ?? 0} selecionada{selected.size === 1 ? '' : 's'}
          </span>
          <Button
            variant="ghost"
            size="sm"
            onClick={() =>
              setSelected(selected.size === unlinked?.length ? new Set() : new Set(unlinked?.map((n) => n.id)))
            }
          >
            {selected.size === unlinked?.length ? 'Limpar seleção' : 'Selecionar todas'}
          </Button>
        </div>
        <ul className="grid max-h-64 gap-px overflow-y-auto">
          {unlinked?.map((note) => (
            <li key={note.id}>
              <label className="flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 hover:bg-accent">
                <input
                  type="checkbox"
                  className="size-4 accent-primary"
                  checked={selected.has(note.id)}
                  onChange={(e) => toggle(note.id, e.target.checked)}
                />
                <span className="min-w-0 flex-1 truncate text-sm">{nameOf(note)}</span>
                <span className="shrink-0 text-xs text-muted-foreground">{formatRelative(note.updatedAt)}</span>
              </label>
            </li>
          ))}
        </ul>

        <DialogFooter className="gap-2">
          <Button variant="outline" disabled={busy} onClick={() => void decide([])}>
            Manter só neste dispositivo
          </Button>
          <Button disabled={busy || selected.size === 0} onClick={() => void decide([...selected])}>
            Sincronizar selecionadas
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
