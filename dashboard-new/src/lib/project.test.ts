import { describe, it, expect } from 'vitest'
import { deriveCardLabel } from './project'

/**
 * Card d24f63f0 (Boss TG7471): derived, display-only `<PROJECT>-<id>` label.
 * Frontend mirror of the server-side deriveCardLabel (src/noa-kanban.ts) so the
 * dashboard can render the label even if an older API response omits it. Empty /
 * missing project falls back to `UNSORTED-<id>` (uncategorized convention).
 */
describe('d24f63f0: deriveCardLabel(project, id)', () => {
  it('renders <PROJECT>-<id> for a canonical project', () => {
    expect(deriveCardLabel('DASH', '8c823cdc')).toBe('DASH-8c823cdc')
  })

  it('upper-cases the project prefix', () => {
    expect(deriveCardLabel('eng', 'abc12345')).toBe('ENG-abc12345')
  })

  it('does not truncate the id', () => {
    const longId = 'abcdef0123456789-very-long-id'
    expect(deriveCardLabel('OPS', longId)).toBe(`OPS-${longId}`)
  })

  it('falls back to UNSORTED-<id> for null / undefined / empty project', () => {
    expect(deriveCardLabel(null, '8c823cdc')).toBe('UNSORTED-8c823cdc')
    expect(deriveCardLabel(undefined, '8c823cdc')).toBe('UNSORTED-8c823cdc')
    expect(deriveCardLabel('', '8c823cdc')).toBe('UNSORTED-8c823cdc')
    expect(deriveCardLabel('  ', '8c823cdc')).toBe('UNSORTED-8c823cdc')
  })
})
