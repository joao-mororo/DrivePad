import { useEffect, useState, type ReactNode } from 'react'
import { Minus, Plus } from 'lucide-react'
import { useTheme } from '@/app/providers/ThemeProvider'
import { useWorkspace } from '@/app/providers/WorkspaceProvider'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Separator } from '@/components/ui/separator'
import { Switch } from '@/components/ui/switch'
import { GoogleAccountSection } from '@/components/settings/GoogleAccountSection'
import { setFontSize } from '@/features/settings/settingsActions'
import { useSettings } from '@/features/settings/useSettings'
import { cn } from '@/lib/utils'
import { requestPersistentStorage, type PersistenceState } from '@/services/storage/persistence'
import { settingsRepository } from '@/services/storage/settingsRepository'
import { FONT_SIZE_MAX, FONT_SIZE_MIN, type ThemePreference } from '@/types/settings'

const THEMES: { value: ThemePreference; label: string }[] = [
  { value: 'light', label: 'Claro' },
  { value: 'dark', label: 'Escuro' },
  { value: 'system', label: 'Sistema' },
]

const PERSISTENCE_LABEL: Record<PersistenceState, string> = {
  persisted: 'Protegido: o navegador não apagará as anotações para liberar espaço.',
  'best-effort':
    'Padrão: o navegador pode liberar espaço em situações extremas. Instale o app ou conecte o Google Drive para mais segurança.',
  unsupported: 'Este navegador não informa a política de armazenamento.',
}

function Row({ label, htmlFor, children }: { label: string; htmlFor?: string; children: ReactNode }) {
  return (
    <div className="flex min-h-9 items-center justify-between gap-4">
      <label htmlFor={htmlFor} className="text-sm">
        {label}
      </label>
      {children}
    </div>
  )
}

export function SettingsDialog() {
  const { dialog, setDialog } = useWorkspace()
  const { settings } = useSettings()
  const { preference, setTheme } = useTheme()
  const { fontSize, wordWrap, showStatusBar } = settings.preferences
  const open = dialog?.type === 'settings'
  const [persistence, setPersistence] = useState<PersistenceState | null>(null)

  useEffect(() => {
    if (open) void requestPersistentStorage().then(setPersistence)
  }, [open])

  return (
    <Dialog open={open} onOpenChange={(o) => !o && setDialog(null)}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Configurações</DialogTitle>
          <DialogDescription className="sr-only">Aparência, editor e armazenamento.</DialogDescription>
        </DialogHeader>

        <section className="grid gap-1" aria-labelledby="settings-appearance">
          <h3 id="settings-appearance" className="text-xs font-medium text-muted-foreground uppercase">
            Aparência
          </h3>
          <Row label="Tema">
            <div role="radiogroup" aria-label="Tema" className="flex rounded-md border p-0.5">
              {THEMES.map((t) => (
                <button
                  key={t.value}
                  type="button"
                  role="radio"
                  aria-checked={preference === t.value}
                  onClick={() => setTheme(t.value)}
                  className={cn(
                    'rounded-sm px-2.5 py-1 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    preference === t.value ? 'bg-accent font-medium' : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </Row>
        </section>

        <Separator />

        <section className="grid gap-1" aria-labelledby="settings-editor">
          <h3 id="settings-editor" className="text-xs font-medium text-muted-foreground uppercase">
            Editor
          </h3>
          <Row label="Tamanho da fonte">
            <div className="flex items-center gap-1">
              <Button
                variant="outline"
                size="icon-xs"
                aria-label="Diminuir fonte"
                disabled={fontSize <= FONT_SIZE_MIN}
                onClick={() => void setFontSize(fontSize - 1)}
              >
                <Minus />
              </Button>
              <span className="w-12 text-center text-sm tabular-nums" aria-live="polite">
                {fontSize} px
              </span>
              <Button
                variant="outline"
                size="icon-xs"
                aria-label="Aumentar fonte"
                disabled={fontSize >= FONT_SIZE_MAX}
                onClick={() => void setFontSize(fontSize + 1)}
              >
                <Plus />
              </Button>
            </div>
          </Row>
          <Row label="Quebra automática de linha" htmlFor="pref-wrap">
            <Switch
              id="pref-wrap"
              checked={wordWrap}
              onCheckedChange={(v) => void settingsRepository.updatePreferences({ wordWrap: v })}
            />
          </Row>
          <Row label="Barra de status" htmlFor="pref-status">
            <Switch
              id="pref-status"
              checked={showStatusBar}
              onCheckedChange={(v) => void settingsRepository.updatePreferences({ showStatusBar: v })}
            />
          </Row>
        </section>

        <Separator />

        <GoogleAccountSection />

        <Separator />

        <section className="grid gap-1.5" aria-labelledby="settings-storage">
          <h3 id="settings-storage" className="text-xs font-medium text-muted-foreground uppercase">
            Armazenamento
          </h3>
          <p className="text-sm">As anotações são salvas automaticamente neste dispositivo.</p>
          {persistence && <p className="text-xs text-muted-foreground">{PERSISTENCE_LABEL[persistence]}</p>}
        </section>
      </DialogContent>
    </Dialog>
  )
}
