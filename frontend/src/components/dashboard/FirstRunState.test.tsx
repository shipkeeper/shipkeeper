import { describe, it, expect, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import i18n from '../../i18n'
import { FirstRunState } from './FirstRunState'

// jsdom ne calcule aucune mise en page : le test vérifie les classes Tailwind qui centrent le texte secondaire.
// Le paragraphe est limité à max-w-sm, plus étroit que le titre : text-center centre ses lignes, mais seul
// items-center sur sa colonne flex centre le bloc lui-même (constaté à la répétition générale du 2026-12-12).
describe('FirstRunState : texte secondaire centré', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en')
  })

  it('la colonne du titre et du texte secondaire centre ses enfants', () => {
    render(<FirstRunState onScan={() => undefined} isScanning={false} />)

    const secondary = screen.getByText('Run a first scout to discover your stacks.')
    const column = secondary.parentElement
    expect(column).toContainElement(screen.getByRole('heading', { name: /has not yet analyzed/i }))
    expect(column).toHaveClass('flex', 'flex-col', 'items-center')
    expect(secondary).toHaveClass('max-w-sm')
    expect(secondary.closest('.text-center')).not.toBeNull()
  })
})
