// Message d'une valeur rejetée ou levée, sans cast : une Error donne son message, une chaîne elle-même. Toute autre
// valeur ne donne que son type, jamais son contenu (un objet inconnu peut porter n'importe quel champ, comme le
// rappelle describeError).
export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === 'string') return err
  return `Non-Error value thrown (${typeof err})`
}
