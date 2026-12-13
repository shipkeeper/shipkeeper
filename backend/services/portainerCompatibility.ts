import semver from 'semver'
import type { PortainerSupportLine } from '../../shared/types'

// Seuil de compatibilité, intégré au code (plus de variable d'environnement). En dessous :
// hissage refusé (E003), sondages permis. 2.27.0 est la borne basse de la plage sur laquelle
// la sémantique de PUT /api/stacks/{id} a été vérifiée dans le code source Portainer
// (2.27.0 → 2.45.2 : remplacement de Env et Option.Prune, détachement des stacks Git), donc
// la plus ancienne version pour laquelle un hissage sans perte d'état est garanti.
// Voir docs/portainer-compatibility.md ; mise à jour : docs/dev/portainer-compatibility-maintenance.md.
export const PORTAINER_MIN_COMPATIBLE_VERSION = '2.27.0'

// Source : https://docs.portainer.io/start/lifecycle - vérifié le 2026-10-24 (page « Last
// updated 1 month ago »). Lignes publiées seulement : les versions « planned » (3.x) n'y sont
// pas, une version plus récente que la dernière ligne listée est considérée comme maintenue
// (la liste est en retard sur les publications, pas l'inverse). Calcul local, sans appel réseau.
export const PORTAINER_SUPPORT_LINES: readonly PortainerSupportLine[] = [
  { line: '2.33', endOfSupport: '2026-05' }, // LTS
  { line: '2.34', endOfSupport: '2025-10' }, // STS
  { line: '2.35', endOfSupport: '2025-11' }, // STS
  { line: '2.36', endOfSupport: '2025-12' }, // STS
  { line: '2.37', endOfSupport: '2026-01' }, // STS
  { line: '2.38', endOfSupport: '2026-02' }, // STS
  { line: '2.39', endOfSupport: '2026-11' }, // LTS
  { line: '2.40', endOfSupport: '2026-04' }, // STS
  { line: '2.41', endOfSupport: '2026-05' }, // STS
  { line: '2.42', endOfSupport: '2026-06' }, // STS
  { line: '2.43', endOfSupport: '2026-07' }, // STS
  { line: '2.44', endOfSupport: '2026-08' }, // STS
  { line: '2.45', endOfSupport: '2027-05' }, // LTS
]

const NEWEST_LINE = PORTAINER_SUPPORT_LINES.reduce((a, b) => (semver.gt(`${b.line}.0`, `${a.line}.0`) ? b : a)).line

// Premier instant (UTC) où la ligne n'est plus maintenue : le 1er du mois suivant.
function supportEndsAt({ endOfSupport }: PortainerSupportLine): number {
  const [year, month] = endOfSupport.split('-').map(Number) as [number, number]
  return Date.UTC(year, month, 1)
}

function lineOf(version: string): string {
  return `${semver.major(version).toString()}.${semver.minor(version).toString()}`
}

export function isPortainerVersionCompatible(version: string): boolean {
  return semver.gte(version, PORTAINER_MIN_COMPATIBLE_VERSION)
}

export function getMaintainedLines(now: Date = new Date()): PortainerSupportLine[] {
  return PORTAINER_SUPPORT_LINES.filter(line => now.getTime() < supportEndsAt(line))
}

export function isPortainerVersionMaintained(version: string, now: Date = new Date()): boolean {
  const entry = PORTAINER_SUPPORT_LINES.find(l => l.line === lineOf(version))
  if (entry) return now.getTime() < supportEndsAt(entry)
  return semver.gt(`${lineOf(version)}.0`, `${NEWEST_LINE}.0`)
}
