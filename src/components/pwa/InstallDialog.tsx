import type { ReactNode } from 'react'
import { EllipsisVertical, MonitorDown, Share, SquarePlus } from 'lucide-react'
import { useWorkspace } from '@/app/providers/WorkspaceProvider'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { detectInstallPlatform, type InstallPlatform } from '@/services/pwa/install'

const Key = ({ children }: { children: ReactNode }) => (
  <span className="inline-flex items-center gap-1 rounded border bg-chrome px-1.5 py-px text-xs font-medium [&_svg]:size-3.5">{children}</span>
)

/** Step-by-step instructions for when the browser does not offer its own prompt. */
function steps(platform: InstallPlatform): { title: string; items: ReactNode[] } {
  switch (platform) {
    case 'ios':
      return {
        title: 'No iPhone ou iPad',
        items: [
          <>Abra esta página no Safari (no iOS 16.4 ou mais recente, também funciona no Chrome e no Edge).</>,
          <>Toque em <Key><Share /> Compartilhar</Key>.</>,
          <>Escolha <Key><SquarePlus /> Adicionar à Tela de Início</Key> e confirme.</>,
        ],
      }
    case 'android':
      return {
        title: 'No Android',
        items: [
          <>Abra o menu do navegador <Key><EllipsisVertical /></Key>.</>,
          <>Toque em <Key>Instalar app</Key> ou <Key>Adicionar à tela inicial</Key>.</>,
        ],
      }
    case 'edge':
      return {
        title: 'No Microsoft Edge',
        items: [
          <>Clique no ícone <Key><MonitorDown /> Aplicativo disponível</Key> na barra de endereços, ou</>,
          <>abra o menu <Key>…</Key> → <Key>Aplicativos</Key> → <Key>Instalar o DrivePad</Key>.</>,
        ],
      }
    case 'chrome':
      return {
        title: 'No Google Chrome',
        items: [
          <>Clique no ícone <Key><MonitorDown /> Instalar</Key> na barra de endereços, ou</>,
          <>abra o menu <Key><EllipsisVertical /></Key> → <Key>Transmitir, salvar e compartilhar</Key> → <Key>Instalar página como app</Key>.</>,
        ],
      }
    case 'safari-mac':
      return {
        title: 'No Safari (macOS Sonoma ou mais recente)',
        items: [<>Menu <Key>Arquivo</Key> → <Key>Adicionar ao Dock</Key>.</>],
      }
    case 'firefox':
      return {
        title: 'No Firefox',
        items: [<>O Firefox para computador não instala sites como aplicativos. Use o Microsoft Edge ou o Google Chrome.</>],
      }
    default:
      return {
        title: 'Neste navegador',
        items: [<>Procure no menu do navegador uma opção como “Instalar” ou “Adicionar à tela inicial”. Edge e Chrome oferecem instalação.</>],
      }
  }
}

/**
 * Shown only when the browser did not hand us its native install prompt
 * (iOS, Firefox, or a Chromium browser that has not offered it yet).
 */
export function InstallDialog() {
  const { dialog, setDialog } = useWorkspace()
  const open = dialog?.type === 'install'
  const { title, items } = steps(detectInstallPlatform())

  return (
    <Dialog open={open} onOpenChange={(o) => !o && setDialog(null)}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Instalar o DrivePad</DialogTitle>
          <DialogDescription>
            Instalado, o DrivePad abre em uma janela própria e funciona sem internet. Suas anotações continuam as mesmas.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-2">
          <p className="text-sm font-medium">{title}</p>
          <ol className="grid list-decimal gap-1.5 pl-5 text-sm leading-relaxed">
            {items.map((item, i) => (
              <li key={i}>{item}</li>
            ))}
          </ol>
        </div>
        <DialogFooter>
          <Button onClick={() => setDialog(null)}>Entendi</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
