import { render, screen, fireEvent } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { MessageActions } from './MessageActions'

const mockSpeak = vi.fn()
const mockStop = vi.fn()
let mockIsPlaying = false

vi.mock('@/lib/hooks/use-notes', () => ({
  useCreateNote: () => ({ mutate: vi.fn(), isPending: false }),
}))

vi.mock('@/lib/hooks/use-translation', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock('@/lib/hooks/use-voice-chat', () => ({
  useSpeakMessage: () => ({
    isPlaying: mockIsPlaying,
    speak: mockSpeak,
    stop: mockStop,
  }),
}))

describe('MessageActions', () => {
  beforeEach(() => {
    mockSpeak.mockReset()
    mockStop.mockReset()
    mockIsPlaying = false
  })

  it('toggles read-aloud and stop on click', () => {
    const { rerender } = render(<MessageActions content="Hello world." />)
    fireEvent.click(screen.getByRole('button', { name: 'Read aloud' }))
    expect(mockSpeak).toHaveBeenCalledWith('Hello world.')

    mockIsPlaying = true
    rerender(<MessageActions content="Hello world." />)
    fireEvent.click(screen.getByRole('button', { name: 'Stop speaking' }))
    expect(mockStop).toHaveBeenCalledTimes(1)
  })
})
