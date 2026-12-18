import { useEffect, useSyncExternalStore } from 'react'
import { toast } from 'sonner'
import { databaseStatus } from '@/database/databaseStatus'

const DATABASE_TOAST = 'drivepad-database'

/** Says why the notes are not showing, when the local database cannot be opened or updated yet. */
export function DatabaseNotice() {
  const status = useSyncExternalStore(databaseStatus.subscribe, databaseStatus.getStatus)

  useEffect(() => void databaseStatus.open(), [])

  useEffect(() => {
    if (status === 'blocked') {
      toast.warning('Feche as outras abas do DrivePad para continuar a atualização.', {
        id: DATABASE_TOAST,
        duration: Infinity,
        dismissible: false,
        description: 'Suas anotações estão guardadas e aparecem em seguida.',
      })
    } else if (status === 'failed') {
      toast.error('Não foi possível abrir as anotações guardadas neste dispositivo.', {
        id: DATABASE_TOAST,
        duration: Infinity,
        description: 'Nada foi apagado. Feche as outras abas do DrivePad e recarregue a página.',
      })
    } else toast.dismiss(DATABASE_TOAST)
  }, [status])

  return null
}
