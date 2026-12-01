import { describe, it, expect } from 'vitest'
import { buildMemoryQueryString, splitKeywords, MEMORY_TIER_LABEL, MEMORY_TIER_STYLE } from './memory'
import { MEMORY_TIERS } from '@/types/memory'

describe('splitKeywords', () => {
  it('returns [] for null/empty', () => {
    expect(splitKeywords(null)).toEqual([])
    expect(splitKeywords('')).toEqual([])
    expect(splitKeywords('   ')).toEqual([])
  })

  it('splits on commas and newlines, trims, drops empties', () => {
    expect(splitKeywords('deploy, gate ,\n fleet,')).toEqual(['deploy', 'gate', 'fleet'])
  })
})

describe('buildMemoryQueryString', () => {
  it('omits empty q/agent and tier=all, always sets limit', () => {
    expect(buildMemoryQueryString({ q: '', tier: 'all', agent: '' }, 100)).toBe(
      '/api/memories?limit=100',
    )
  })

  it('includes tier when a concrete tier is chosen', () => {
    expect(buildMemoryQueryString({ q: '', tier: 'hot' }, 50)).toBe(
      '/api/memories?tier=hot&limit=50',
    )
  })

  it('includes mode ONLY when a query is present', () => {
    // mode without q -> dropped
    expect(buildMemoryQueryString({ q: '', tier: 'all', mode: 'hybrid' }, 10)).toBe(
      '/api/memories?limit=10',
    )
    // mode with q -> kept
    const withQ = buildMemoryQueryString({ q: 'deploy', tier: 'all', mode: 'hybrid' }, 10)
    expect(withQ).toContain('q=deploy')
    expect(withQ).toContain('mode=hybrid')
  })

  it('trims the query before sending', () => {
    expect(buildMemoryQueryString({ q: '  gate  ', tier: 'all' }, 20)).toContain('q=gate')
  })

  it('includes agent when provided', () => {
    expect(buildMemoryQueryString({ q: '', tier: 'all', agent: 'scout' }, 5)).toBe(
      '/api/memories?agent=scout&limit=5',
    )
  })
})

describe('tier palette coverage', () => {
  it('has a label and style for every canonical tier', () => {
    for (const tier of MEMORY_TIERS) {
      expect(MEMORY_TIER_LABEL[tier]).toBeTruthy()
      expect(MEMORY_TIER_STYLE[tier].chip).toBeTruthy()
      expect(MEMORY_TIER_STYLE[tier].rail).toBeTruthy()
    }
  })
})
