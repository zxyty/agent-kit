/** When a conversation is compacted by itself, for windows large and small. */
import { describe, expect, it } from 'vitest'
import { resolveCompactSpec, resolveConfig, resolveTargetPolicy } from '../../../runtime/packages/compaction/compaction-basic/src/config.ts'

const at = (window: number, config = {}, reserved = 0) => resolveCompactSpec(resolveTargetPolicy(resolveConfig(config), { provider: 'p', model: 'm' }), window, reserved)

describe('the point of compaction', () => {
  it('is before the window is full, however small it is', () => {
    expect([1_000_000, 200_000, 128_000, 65_536, 32_768, 8_192].map(w => at(w).thresholdTokens)).toEqual([800_000, 150_000, 96_000, 49_152, 24_576, 6_144])
    for (const w of [1_000_000, 128_000, 65_536, 8_192]) { const s = at(w); expect(s.retainTokens).toBeLessThan(s.thresholdTokens); expect(s.thresholdTokens + s.maxTokens).toBeLessThanOrEqual(w) }
  })
  it('what was set is taken as it was set', () => {
    expect(at(128_000, { headroomTokens: 65_536 })).toMatchObject({ thresholdTokens: 62_464, maxTokens: 65_536 })
    expect(at(65_536, { maxTokens: 9_000 })).toMatchObject({ thresholdTokens: 49_152, maxTokens: 9_000 })
    expect(() => at(65_536, { headroomTokens: 65_536 })).toThrow(/no pressure budget/)
    expect(at(65_536, {}, 6_000).thresholdTokens).toBe(43_152)
  })
})
