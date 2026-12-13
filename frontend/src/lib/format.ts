export function formatDuration(ms: number): string {
  const totalSeconds = Math.round(ms / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60

  if (minutes === 0) return `${seconds.toString()} s`
  return `${minutes.toString()} min ${seconds.toString()} s`
}

// Locale des dates affichées, d'après la langue de l'interface (fr ou en).
export function dateLocale(lng: string): string {
  return lng === 'fr' ? 'fr-FR' : 'en-GB'
}

// « 14:02 »
export function formatTime(iso: string, locale: string): string {
  return new Date(iso).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
}

// « 07/11 14:02 »
export function formatDayMonthTime(iso: string, locale: string): string {
  return new Date(iso).toLocaleString(locale, { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
}
