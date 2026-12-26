import { describe, it, expect, afterEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from '../../i18n'
import { LanguageBlock } from './LanguageBlock'

const STORAGE_KEY = 'shipkeeper.language'

describe('LanguageBlock', () => {
  afterEach(async () => {
    localStorage.setItem(STORAGE_KEY, 'fr')
    await i18n.changeLanguage('fr')
  })

  // Le choix fait dans Paramètres est mémorisé sur ce navigateur : il prime ensuite sur DEFAULT_LANGUAGE.
  it('clic sur English → langue changée et mémorisée', async () => {
    render(<LanguageBlock />)

    await userEvent.click(screen.getByRole('button', { name: 'English' }))

    expect(i18n.language).toBe('en')
    expect(localStorage.getItem(STORAGE_KEY)).toBe('en')
  })
})
