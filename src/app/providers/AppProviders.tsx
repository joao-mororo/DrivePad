import type { ReactNode } from 'react'
import { ThemeProvider } from '@/app/providers/ThemeProvider'
import { WorkspaceProvider } from '@/app/providers/WorkspaceProvider'
import { Toaster } from '@/components/ui/sonner'
import { TooltipProvider } from '@/components/ui/tooltip'

export function AppProviders({ children }: { children: ReactNode }) {
  return (
    <ThemeProvider>
      <TooltipProvider delayDuration={500}>
        <WorkspaceProvider>{children}</WorkspaceProvider>
        <Toaster position="bottom-center" />
      </TooltipProvider>
    </ThemeProvider>
  )
}
