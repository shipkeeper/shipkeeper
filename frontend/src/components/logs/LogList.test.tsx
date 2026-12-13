import { describe, it, expect, afterEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import i18n from '../../i18n'
import { LogList } from './LogList'
import type { LogEntry } from '../../../../shared/types'

function deployLog(id: number, status: string): LogEntry {
  return { id, type: 'deploy', environment: 'host-a', status, started_at: '2026-11-20T10:00:00.000Z', finished_at: null, actor: 'alice' }
}

// Statuts d'un hissage (conception B) traduits sur la page des journaux ; un statut inconnu de l'interface
// s'affiche tel quel plutôt qu'une clé i18n.
describe('LogList : statuts traduits', () => {
  afterEach(async () => {
    await i18n.changeLanguage('fr')
  })

  it.each([
    ['fr', ['Déploiement', 'Vérification', 'Inconnu', 'Interrompu', 'Succès', 'Erreur']],
    ['en', ['Deploying', 'Verifying', 'Unknown', 'Interrupted', 'Success', 'Error']],
  ] as const)('%s', async (language, labels) => {
    await i18n.changeLanguage(language)
    render(<LogList logs={['deploying', 'verifying', 'unknown', 'interrupted', 'success', 'error'].map((status, i) => deployLog(i, status))} />)

    for (const label of labels) expect(screen.getByText(label)).toBeInTheDocument()
  })

  it('statut sans traduction : affiché tel quel, jamais la clé', async () => {
    await i18n.changeLanguage('fr')
    render(<LogList logs={[deployLog(1, 'pending')]} />)

    expect(screen.getByText('pending')).toBeInTheDocument()
    expect(screen.queryByText(/logs\.status/)).not.toBeInTheDocument()
  })
})
