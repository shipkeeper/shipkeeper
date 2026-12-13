// Mutex en mémoire par username (finding #3, audit sécurité 2026-07-27). Ferme la fenêtre de
// concurrence que la transaction Kysely du backoff ne couvre pas à elle seule : le SELECT
// initial et l'appel à verifyPassword (scrypt) se produisent hors transaction. Un attaquant
// distribué sur plusieurs hôtes ne peut donc plus obtenir N essais par "round" sur le même
// compte - jamais un verrou global, un compte différent n'attend jamais un autre compte.
const locks = new Map<string, Promise<unknown>>()

export async function withLoginLock<T>(username: string, fn: () => Promise<T>): Promise<T> {
  const previous = locks.get(username) ?? Promise.resolve()
  // Ne jamais laisser le rejet d'un appel précédent bloquer la file - on chaîne sur les deux
  // branches (succès et échec) de la requête précédente pour toujours exécuter fn() ensuite.
  const current = previous.then(() => fn(), () => fn())

  // Ce qui est stocké dans la Map ne doit jamais rejeter lui-même, sinon la PROCHAINE requête
  // chaînée dessus (le `previous.then(...)` du prochain appel) court-circuiterait immédiatement
  // au lieu d'attendre la fin réelle de celle-ci.
  const lockSlot = current.then(() => undefined, () => undefined)
  locks.set(username, lockSlot)

  try {
    return await current
  } finally {
    // Libération garantie même si fn() rejette - sinon une exception provoquée exprès par un
    // attaquant laisserait le compte verrouillé indéfiniment (DoS ciblé par compte).
    // Comparaison d'identité avant purge : ne retirer l'entrée que si aucune requête suivante
    // n'a déjà posé son propre verrou pour ce username entre-temps.
    if (locks.get(username) === lockSlot) {
      locks.delete(username)
    }
  }
}
