/**
 * Legacy main-agent id aliasing (card 1413cd3e).
 *
 * After the marveen -> noa identity migration, inter-agent messages addressed to
 * the legacy id "marveen" route to a non-existent `agent-marveen` tmux session,
 * strand, and hard-fail at the 6h delivery TTL into a spurious "GIVEN UP"
 * backstop alert. resolveCanonicalAgentId maps a legacy id to the canonical
 * MAIN_AGENT_ID so routing/create normalize it away.
 */
import { describe, it, expect } from 'vitest'
import { resolveCanonicalAgentId, canonicalAgentId, MAIN_AGENT_ID } from '../config.js'

describe('resolveCanonicalAgentId (pure seam)', () => {
  const MAIN = 'noa'
  const LEGACY = ['marveen']

  it('maps a legacy main-agent id to the canonical main id', () => {
    expect(resolveCanonicalAgentId('marveen', MAIN, LEGACY)).toBe('noa')
  })

  it('leaves the canonical main id unchanged', () => {
    expect(resolveCanonicalAgentId('noa', MAIN, LEGACY)).toBe('noa')
  })

  it('leaves a non-main agent id unchanged', () => {
    expect(resolveCanonicalAgentId('dave', MAIN, LEGACY)).toBe('dave')
  })

  it('matches the legacy id case- and whitespace-insensitively', () => {
    expect(resolveCanonicalAgentId('  Marveen ', MAIN, LEGACY)).toBe('noa')
    expect(resolveCanonicalAgentId('MARVEEN', MAIN, LEGACY)).toBe('noa')
  })

  it('returns a non-legacy id verbatim (no trimming of pass-through ids)', () => {
    // Only legacy matches are normalized; everything else is byte-for-byte
    // preserved so existing agent ids are never mangled.
    expect(resolveCanonicalAgentId(' dave ', MAIN, LEGACY)).toBe(' dave ')
  })

  it('supports multiple configured legacy aliases', () => {
    expect(resolveCanonicalAgentId('marvin', MAIN, ['marveen', 'marvin'])).toBe('noa')
  })

  it('is a no-op when the legacy list is empty', () => {
    expect(resolveCanonicalAgentId('marveen', MAIN, [])).toBe('marveen')
  })
})

describe('canonicalAgentId (production binding)', () => {
  it('normalizes the legacy main id to the live MAIN_AGENT_ID', () => {
    // Default test env: MAIN_AGENT_ID='noa', LEGACY_MAIN_AGENT_IDS=['marveen'].
    expect(canonicalAgentId('marveen')).toBe(MAIN_AGENT_ID)
  })

  it('leaves an ordinary agent id untouched', () => {
    expect(canonicalAgentId('dave')).toBe('dave')
  })

  it('never aliases the canonical id to itself via the legacy filter', () => {
    expect(canonicalAgentId(MAIN_AGENT_ID)).toBe(MAIN_AGENT_ID)
  })
})
