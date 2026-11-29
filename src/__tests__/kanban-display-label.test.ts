/**
 * Card d24f63f0 (Boss TG7471): kanban cards must expose a human-legible DERIVED
 * display label of the form `<PROJECT>-<id>` (e.g. a card with project=DASH,
 * id=8c823cdc renders as `DASH-8c823cdc`).
 *
 * Design (locked by card scope):
 *   - DERIVED display-only, NOT a stored column: no DB migration, no char-limit,
 *     no truncation. Existing cards get it automatically because it is computed
 *     from the already-stored `project` + `id`.
 *   - This is DISTINCT from the `code` field (PREFIX-NNN sequence, cf0d1bfe): the
 *     label embeds the raw hex `id`, so a card can always be cited unambiguously
 *     even before/without a code.
 *   - Empty/missing project falls back to `UNSORTED-<id>` (documented convention,
 *     mirrors the "Egyéb"/uncategorized lane the dashboard already renders).
 */
import { describe, it, expect } from 'vitest'
import { deriveCardLabel } from '../noa-kanban.js'

describe('d24f63f0: deriveCardLabel(project, id)', () => {
  it('renders <PROJECT>-<id> for a card with a canonical project', () => {
    expect(deriveCardLabel('DASH', '8c823cdc')).toBe('DASH-8c823cdc')
  })

  it('upper-cases a lower/mixed-case project so the label prefix is canonical', () => {
    expect(deriveCardLabel('dash', '8c823cdc')).toBe('DASH-8c823cdc')
    expect(deriveCardLabel('Eng', 'abc12345')).toBe('ENG-abc12345')
  })

  it('does NOT truncate the id (no char-limit)', () => {
    const longId = 'abcdef0123456789-very-long-id'
    expect(deriveCardLabel('OPS', longId)).toBe(`OPS-${longId}`)
  })

  it('falls back to UNSORTED-<id> when project is null', () => {
    expect(deriveCardLabel(null, '8c823cdc')).toBe('UNSORTED-8c823cdc')
  })

  it('falls back to UNSORTED-<id> when project is undefined', () => {
    expect(deriveCardLabel(undefined, '8c823cdc')).toBe('UNSORTED-8c823cdc')
  })

  it('falls back to UNSORTED-<id> when project is an empty / whitespace string', () => {
    expect(deriveCardLabel('', '8c823cdc')).toBe('UNSORTED-8c823cdc')
    expect(deriveCardLabel('   ', '8c823cdc')).toBe('UNSORTED-8c823cdc')
  })
})
