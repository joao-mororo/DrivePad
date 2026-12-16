import { toast } from 'sonner'

export function reportStorageError(message: string, error: unknown) {
  console.error(message, error)
  toast.error(message, { description: 'O armazenamento local do navegador recusou a operação.' })
}
