// navigator.clipboard n'existe que dans un contexte sécurisé (HTTPS/localhost) ; en HTTP simple
// (ex: accès par IP LAN sans TLS), il est undefined et writeText() lève une TypeError synchrone.
// document.execCommand('copy') sur un <textarea> hors écran reste la seule voie de repli hors
// contexte sécurisé (technique pré-Clipboard API, dépréciée mais toujours supportée).
export async function safeCopyToClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      return false
    }
  }

  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.style.position = 'fixed'
  textarea.style.opacity = '0'
  textarea.style.pointerEvents = 'none'
  document.body.appendChild(textarea)
  textarea.focus()
  textarea.select()

  try {
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    document.body.removeChild(textarea)
  }
}
