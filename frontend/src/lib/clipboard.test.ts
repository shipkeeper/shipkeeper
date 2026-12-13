import { describe, it, expect, vi, afterEach } from 'vitest'
import { safeCopyToClipboard } from './clipboard'

describe('safeCopyToClipboard', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true })
  })

  it('uses navigator.clipboard.writeText when available', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })

    const ok = await safeCopyToClipboard('hello')

    expect(writeText).toHaveBeenCalledWith('hello')
    expect(ok).toBe(true)
  })

  it('falls back to document.execCommand when navigator.clipboard is undefined (insecure context)', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true })
    let copiedValue = ''
    const execCommand = vi.fn().mockImplementation(() => {
      copiedValue = document.activeElement instanceof HTMLTextAreaElement ? document.activeElement.value : ''
      return true
    })
    document.execCommand = execCommand

    const ok = await safeCopyToClipboard('fallback text')

    expect(execCommand).toHaveBeenCalledWith('copy')
    expect(copiedValue).toBe('fallback text')
    expect(ok).toBe(true)
    expect(document.querySelector('textarea')).toBeNull()
  })

  it('returns false without throwing when both clipboard and execCommand fail', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true })
    document.execCommand = vi.fn().mockReturnValue(false)

    const ok = await safeCopyToClipboard('nope')

    expect(ok).toBe(false)
  })
})
