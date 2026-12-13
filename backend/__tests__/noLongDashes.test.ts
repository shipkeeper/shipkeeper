import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const REPO_ROOT = path.resolve(__dirname, '../..')

// Par point de code, pour que ce test ne contienne jamais les caractères qu'il interdit.
const EM_DASH = String.fromCodePoint(0x2014)
const EN_DASH = String.fromCodePoint(0x2013)
const LONG_DASH = new RegExp(`[${EM_DASH}${EN_DASH}]`)

// Fichiers dont le texte atteint l'utilisateur, contrôlés en entier :
// - interface, notifications ntfy, catalogue d'erreurs et sa documentation générée ;
// - portainer.ts et deployQueue.ts : les erreurs de hissage vont dans error_message, affiché par les logs ;
// - routes/admin.ts : message d'erreur renvoyé par l'API.
const USER_FACING_FILES = [
  'frontend/src/i18n/fr.json',
  'frontend/src/i18n/en.json',
  'backend/i18n/notifications.ts',
  'backend/errors/catalog.ts',
  'backend/errors/render.ts',
  'docs/errors.md',
  'backend/services/portainer.ts',
  'backend/services/deployQueue.ts',
  'backend/routes/admin.ts',
]

function findLongDashes(file: string, content: string): string[] {
  return content.split('\n').flatMap((line, index) =>
    LONG_DASH.test(line) ? [`${file}:${(index + 1).toString()}: ${line.trim()}`] : []
  )
}

describe('aucun tiret long dans les textes visibles par l\'utilisateur', () => {
  it.each(USER_FACING_FILES)('%s', file => {
    const hits = findLongDashes(file, readFileSync(path.join(REPO_ROOT, file), 'utf8'))

    expect(hits, `Tiret long à remplacer par « - » :\n${hits.join('\n')}`).toEqual([])
  })

  it('le détecteur nomme le fichier et la ligne, pour les deux caractères', () => {
    const content = `ok\navec ${EM_DASH} cadratin\nok\navec ${EN_DASH} demi-cadratin\nun - tiret court`

    expect(findLongDashes('a.json', content)).toEqual([
      `a.json:2: avec ${EM_DASH} cadratin`,
      `a.json:4: avec ${EN_DASH} demi-cadratin`,
    ])
  })
})
