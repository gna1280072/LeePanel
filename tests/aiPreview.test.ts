import { describe, expect, it } from 'vitest'
import { previewSeconds, validApiKey } from '../src/components/assistant/AiSettings'

describe('model confirmation', () => {
  it('uses the original deadline even after a delayed preview or a suspended window', () => {
    const deadline = 1_780_000_000_000
    expect(previewSeconds(deadline, deadline - 120_000)).toBe(120)
    expect(previewSeconds(deadline, deadline - 1)).toBe(1)
    expect(previewSeconds(deadline, deadline)).toBe(0)
    expect(previewSeconds(deadline, deadline + 301_000)).toBe(0)
    expect(previewSeconds(null)).toBe(0)
    expect(previewSeconds(NaN)).toBe(0)
  })

  it('checks temporary credentials locally with the same bounds as the backend', () => {
    expect(validApiKey(' sk-a ')).toBe(true)
    expect(validApiKey('sk-' + 'x'.repeat(253))).toBe(true)
    for (const s of ['', '   ', 'sk-', 'SK-a', 'sk-x y', 'sk-x\ny', 'sk-中', 'sk-' + 'x'.repeat(254)]) {
      expect(validApiKey(s)).toBe(false)
    }
  })
})
