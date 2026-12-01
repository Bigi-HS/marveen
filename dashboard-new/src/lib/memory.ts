// Pure helpers behind the Memory browser view (no DOM, no React). Tier palette
// mapping (spec §7), the query-string builder for GET /api/memories, and keyword
// splitting. All token keys -- never inline hex (INV-3).

import type { MemoryTier, MemoryQuery } from '@/types/memory'

/** Human label for a tier (spec uses the English tier names verbatim). */
export const MEMORY_TIER_LABEL: Record<MemoryTier, string> = {
  hot: 'Hot',
  warm: 'Warm',
  cold: 'Cold',
  shared: 'Shared',
}

/**
 * Tier -> Tailwind token classes (spec §7):
 *   hot    = status-in-progress (fényes cyan = accent)
 *   warm   = status-planned (neutral/tompa)
 *   cold   = neutral (szürke)
 *   shared = primary narancs (shared-hub prominence)
 * `chip` styles the badge, `rail` the left accent bar on a card/column.
 */
export const MEMORY_TIER_STYLE: Record<MemoryTier, { chip: string; rail: string; text: string }> = {
  hot: {
    chip: 'bg-accent/15 text-accent ring-1 ring-inset ring-accent/30',
    rail: 'before:bg-accent',
    text: 'text-accent',
  },
  warm: {
    chip: 'bg-status-planned/15 text-status-planned ring-1 ring-inset ring-status-planned/30',
    rail: 'before:bg-status-planned',
    text: 'text-status-planned',
  },
  cold: {
    chip: 'bg-bg-elevated/70 text-text-muted ring-1 ring-inset ring-border',
    rail: 'before:bg-border',
    text: 'text-text-muted',
  },
  shared: {
    chip: 'bg-primary/15 text-primary ring-1 ring-inset ring-primary/30',
    rail: 'before:bg-primary',
    text: 'text-primary',
  },
}

/** Split a comma/space-separated keyword string into trimmed, non-empty tokens. */
export function splitKeywords(raw: string | null | undefined): string[] {
  if (!raw) return []
  return raw
    .split(/[,\n]+/)
    .map((k) => k.trim())
    .filter((k) => k.length > 0)
}

/**
 * Build the GET /api/memories query string from the current filter state.
 * Omits empty params so the backend applies its own defaults (tier='all' and an
 * empty agent/q are simply not sent). `mode` is only meaningful with a query, so
 * it is appended only when `q` is present.
 */
export function buildMemoryQueryString(query: Partial<MemoryQuery>, limit = 100): string {
  const params = new URLSearchParams()
  const q = (query.q ?? '').trim()
  if (q) params.set('q', q)
  if (query.agent) params.set('agent', query.agent)
  if (query.tier && query.tier !== 'all') params.set('tier', query.tier)
  if (q && query.mode) params.set('mode', query.mode)
  params.set('limit', String(limit))
  return `/api/memories?${params.toString()}`
}
