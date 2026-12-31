import { render, screen, fireEvent } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { SetupBanner } from './SetupBanner'

const mockUseCredentialStatus = vi.fn()
const mockUseEnvStatus = vi.fn()

vi.mock('@/lib/hooks/use-credentials', () => ({
  useCredentialStatus: () => mockUseCredentialStatus(),
  useEnvStatus: () => mockUseEnvStatus(),
}))

vi.mock('@/lib/hooks/use-translation', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

describe('SetupBanner', () => {
  beforeEach(() => {
    window.localStorage.clear()
    mockUseCredentialStatus.mockReturnValue({
      data: { encryption_configured: true, source: { openai: 'environment' } },
    })
    mockUseEnvStatus.mockReturnValue({
      data: { openai: true },
    })
  })

  it('dismisses the migration banner and reappears if the provider set changes', () => {
    const { rerender } = render(<SetupBanner />)
    expect(screen.getByText('setupBanner.migrationAvailable')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss migration banner' }))
    expect(screen.queryByText('setupBanner.migrationAvailable')).toBeNull()

    // Re-mounting with the same provider set stays dismissed
    rerender(<SetupBanner />)
    expect(screen.queryByText('setupBanner.migrationAvailable')).toBeNull()

    // Adding a new environment provider makes it reappear
    mockUseCredentialStatus.mockReturnValue({
      data: { encryption_configured: true, source: { openai: 'environment', anthropic: 'environment' } },
    })
    mockUseEnvStatus.mockReturnValue({
      data: { openai: true, anthropic: true },
    })
    rerender(<SetupBanner />)
    expect(screen.getByText('setupBanner.migrationAvailable')).toBeInTheDocument()
  })
})
