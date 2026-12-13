import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import '../i18n'

import { Setup } from './Setup'

function renderSetup() {
  return render(
    <MemoryRouter initialEntries={['/setup']}>
      <Routes>
        <Route path="/login" element={<div>Login Page</div>} />
        <Route path="/setup" element={<Setup />} />
      </Routes>
    </MemoryRouter>
  )
}

describe('Setup', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('keeps the form hidden while the setup check is pending', () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(() => new Promise(() => {})))
    renderSetup()
    expect(screen.queryByRole('button', { name: /begin/i })).not.toBeInTheDocument()
  })

  it('shows the wizard once setupRequired is true', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ setupRequired: true }),
    }))
    renderSetup()
    await waitFor(() => { expect(screen.getByText('ShipKeeper')).toBeInTheDocument() })
    expect(screen.queryByText('Login Page')).not.toBeInTheDocument()
  })

  it('redirects to /login when setupRequired is false', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ setupRequired: false }),
    }))
    renderSetup()
    await waitFor(() => { expect(screen.getByText('Login Page')).toBeInTheDocument() })
  })

  it('fails closed and redirects to /login on network failure', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network down')))
    renderSetup()
    await waitFor(() => { expect(screen.getByText('Login Page')).toBeInTheDocument() })
  })

  it('fails closed and redirects to /login when the check response is not ok', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 500 }))
    renderSetup()
    await waitFor(() => { expect(screen.getByText('Login Page')).toBeInTheDocument() })
  })
})
