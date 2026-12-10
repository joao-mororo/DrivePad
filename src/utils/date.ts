const rtf = new Intl.RelativeTimeFormat('pt-BR', { numeric: 'auto' })

/** Short, human date for the note list: "agora", "há 5 minutos", "ontem", "3 de dez.". */
export function formatRelative(timestamp: number, now = Date.now()): string {
  const diff = timestamp - now
  const minutes = Math.round(diff / 60_000)
  if (Math.abs(minutes) < 1) return 'agora'
  if (Math.abs(minutes) < 60) return rtf.format(minutes, 'minute')
  const hours = Math.round(minutes / 60)
  if (Math.abs(hours) < 24) return rtf.format(hours, 'hour')
  const days = Math.round(hours / 24)
  if (Math.abs(days) < 7) return rtf.format(days, 'day')
  const date = new Date(timestamp)
  const sameYear = date.getFullYear() === new Date(now).getFullYear()
  return date.toLocaleDateString('pt-BR', {
    day: 'numeric',
    month: 'short',
    ...(sameYear ? {} : { year: 'numeric' }),
  })
}

export function formatFull(timestamp: number): string {
  return new Date(timestamp).toLocaleString('pt-BR', { dateStyle: 'long', timeStyle: 'short' })
}
