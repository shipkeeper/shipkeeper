import { ERROR_CATALOG, type ErrorCode, type ErrorSeverity } from './catalog'

const GENERATED_HEADER =
  '<!-- Généré automatiquement depuis backend/errors/catalog.ts - ne pas éditer directement. Régénérer avec npm run docs:errors -->'

const SECTION_TITLES: Record<ErrorSeverity, string> = {
  fatal: '## Erreurs fatales (démarrage bloqué)',
  warning: '## Avertissements opérationnels (service dégradé, ShipKeeper continue)',
}

function codesBySeverity(severity: ErrorSeverity): ErrorCode[] {
  // Tri lexicographique valide tant que les codes sont zero-paddés sur 3 chiffres
  // (E001-E999) - le tri numérique et le tri de chaînes coïncident à largeur fixe.
  return (Object.keys(ERROR_CATALOG) as ErrorCode[])
    .filter(code => ERROR_CATALOG[code].severity === severity)
    .sort()
}

function renderEntry(code: ErrorCode): string {
  const { cause, solution } = ERROR_CATALOG[code]
  const anchor = code.toLowerCase()
  return [`### <a id="${anchor}"></a>\`${code}\` - ${cause}`, '', `**Solution :** ${solution}`].join('\n')
}

function renderSection(severity: ErrorSeverity): string {
  const codes = codesBySeverity(severity)
  const entries = codes.map(renderEntry)

  return [SECTION_TITLES[severity], '', entries.join('\n\n')].join('\n')
}

export function renderErrorCatalogMarkdown(): string {
  return [
    GENERATED_HEADER,
    '',
    '# Catalogue des erreurs',
    '',
    renderSection('fatal'),
    '',
    renderSection('warning'),
    '',
  ].join('\n')
}
