import { v4 as uuidv4 } from 'uuid'

// crypto.randomUUID() n'existe que dans un contexte sécurisé (HTTPS/localhost) ; en HTTP simple
// (ex: accès par IP LAN sans TLS), il est undefined et lève une TypeError. Le paquet `uuid`
// (déjà utilisé côté backend) repose sur crypto.getRandomValues, disponible hors contexte
// sécurisé - on l'utilise en repli plutôt que de réassembler un UUID v4 à la main.
export function safeRandomUUID(): string {
  return typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : uuidv4()
}
