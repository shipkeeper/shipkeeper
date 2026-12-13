import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { MockInstance } from 'vitest'
import { render, screen } from '@testing-library/react'
import '../../i18n'
import { EnvVarInstructionsModal } from './EnvVarInstructionsModal'

describe('EnvVarInstructionsModal', () => {
  let fetchSpy: MockInstance<typeof globalThis.fetch>

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, 'fetch')
  })

  afterEach(() => {
    fetchSpy.mockRestore()
  })

  it('shows the ntfy variables when opened for ntfy', () => {
    render(<EnvVarInstructionsModal isOpen onClose={() => {}} integration="ntfy" />)

    expect(screen.getByText(/NTFY_URL=https:\/\/ntfy\.sh/)).toBeInTheDocument()
    expect(screen.getByText(/NTFY_TOPIC=shipkeeper-notifications/)).toBeInTheDocument()
    expect(screen.getByText(/NTFY_TOKEN=tk_/)).toBeInTheDocument()
    expect(screen.getByText(/n'a besoin que du droit d'écriture sur le topic/)).toBeInTheDocument()
  })

  it('shows no ntfy token note for other integrations', () => {
    render(<EnvVarInstructionsModal isOpen onClose={() => {}} integration="dockerhub" />)

    expect(screen.queryByText(/droit d'écriture sur le topic/)).not.toBeInTheDocument()
  })

  it('shows the dockerhub variables when opened for dockerhub', () => {
    render(<EnvVarInstructionsModal isOpen onClose={() => {}} integration="dockerhub" />)

    expect(screen.getByText(/DOCKERHUB_USERNAME=myusername/)).toBeInTheDocument()
    expect(screen.getByText(/DOCKERHUB_TOKEN=/)).toBeInTheDocument()
    expect(screen.queryByText(/NTFY_URL/)).not.toBeInTheDocument()
  })

  it('shows the airflow variables when opened for airflow', () => {
    render(<EnvVarInstructionsModal isOpen onClose={() => {}} integration="airflow" />)

    expect(screen.getByText(/AIRFLOW_URL=/)).toBeInTheDocument()
    expect(screen.getByText(/AIRFLOW_TOKEN=/)).toBeInTheDocument()
  })

  it('shows the llm variables when opened for llm', () => {
    render(<EnvVarInstructionsModal isOpen onClose={() => {}} integration="llm" />)

    expect(screen.getByText(/LLM_PLATFORM=ollama/)).toBeInTheDocument()
    expect(screen.getByText(/LLM_MODEL=llama3/)).toBeInTheDocument()
  })

  it('renders nothing when integration is null', () => {
    const { container } = render(<EnvVarInstructionsModal isOpen onClose={() => {}} integration={null} />)

    expect(container).toBeEmptyDOMElement()
  })

  it('triggers no network call while open or closed', () => {
    const { rerender } = render(<EnvVarInstructionsModal isOpen onClose={() => {}} integration="ntfy" />)
    rerender(<EnvVarInstructionsModal isOpen={false} onClose={() => {}} integration="ntfy" />)

    expect(fetchSpy).not.toHaveBeenCalled()
  })
})
