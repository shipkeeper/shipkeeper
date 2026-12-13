import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import '../../i18n'
import { CopyButton } from './CopyButton'

describe('CopyButton', () => {
  let writeText: ReturnType<typeof vi.fn>

  beforeEach(() => {
    writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })
  })

  it('copies exactly the provided text block', async () => {
    const text = 'NTFY_URL=https://ntfy.sh\nNTFY_TOPIC=shipkeeper-notifications'
    render(<CopyButton text={text} />)

    fireEvent.click(screen.getByRole('button'))

    await waitFor(() => { expect(writeText).toHaveBeenCalledTimes(1) })
    expect(writeText).toHaveBeenCalledWith(text)
  })

  it('falls back to execCommand and still copies when navigator.clipboard is undefined (insecure context)', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true })
    document.execCommand = vi.fn().mockReturnValue(true)

    render(<CopyButton text="fallback text" />)
    fireEvent.click(screen.getByRole('button'))

    await waitFor(() => { expect(screen.getByText('Copié')).toBeInTheDocument() })
  })

  it('shows an explicit failure state instead of throwing when both clipboard and execCommand fail', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true })
    document.execCommand = vi.fn().mockReturnValue(false)

    render(<CopyButton text="fallback text" />)
    fireEvent.click(screen.getByRole('button'))

    await waitFor(() => { expect(screen.getByText('Échec de la copie')).toBeInTheDocument() })
  })
})
