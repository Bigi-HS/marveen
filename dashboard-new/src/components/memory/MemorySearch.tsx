import { Search, X } from 'lucide-react'
import { cn } from '@/lib/cn'
import { MEMORY_TIERS, type MemorySearchMode, type MemoryTier } from '@/types/memory'
import { MEMORY_TIER_LABEL } from '@/lib/memory'

export type TierFilter = MemoryTier | 'all'

/**
 * Filter controls for the Memory browser (view plan §4): a keyword box, a tier
 * segmented filter, and an fts/hybrid mode toggle. Fully controlled -- the parent
 * (MemoryPage) owns the debounce + refetch. Read-only (no write affordance).
 */
export function MemorySearch({
  q,
  tier,
  mode,
  onQ,
  onTier,
  onMode,
}: {
  q: string
  tier: TierFilter
  mode: MemorySearchMode
  onQ: (value: string) => void
  onTier: (value: TierFilter) => void
  onMode: (value: MemorySearchMode) => void
}) {
  const tiers: TierFilter[] = ['all', ...MEMORY_TIERS]

  return (
    <div className="surface-card flex flex-col gap-3 rounded-xl border border-border p-3 sm:flex-row sm:items-center">
      {/* keyword box */}
      <div className="relative flex-1">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-text-muted" />
        <input
          type="search"
          value={q}
          onChange={(e) => onQ(e.target.value)}
          placeholder="Keresés kulcsszóra…"
          aria-label="Keresés az emlékekben"
          className="w-full rounded-lg border border-border bg-bg-deep py-2 pl-9 pr-9 text-sm text-text placeholder:text-text-muted/70 focus:border-accent focus:outline-none focus:ring-1 focus:ring-accent"
        />
        {q && (
          <button
            type="button"
            onClick={() => onQ('')}
            aria-label="Keresés törlése"
            className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-text-muted hover:text-text"
          >
            <X className="h-4 w-4" />
          </button>
        )}
      </div>

      {/* tier segmented filter */}
      <div className="flex flex-wrap gap-1" role="group" aria-label="Tier szűrő">
        {tiers.map((t) => (
          <button
            key={t}
            type="button"
            onClick={() => onTier(t)}
            aria-pressed={tier === t}
            className={cn(
              'rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors',
              tier === t
                ? 'border-primary bg-primary/15 text-text'
                : 'border-border text-text-muted hover:text-text',
            )}
          >
            {t === 'all' ? 'Mind' : MEMORY_TIER_LABEL[t]}
          </button>
        ))}
      </div>

      {/* fts/hybrid mode toggle -- only meaningful with a query */}
      <div
        className={cn('flex gap-1', !q && 'pointer-events-none opacity-40')}
        role="group"
        aria-label="Keresési mód"
      >
        {(['fts', 'hybrid'] as MemorySearchMode[]).map((m) => (
          <button
            key={m}
            type="button"
            disabled={!q}
            onClick={() => onMode(m)}
            aria-pressed={mode === m}
            title={m === 'hybrid' ? 'Vektoros (hybrid) keresés' : 'Kulcsszavas (fts) keresés'}
            className={cn(
              'rounded-lg border px-2.5 py-1.5 text-xs font-medium uppercase tracking-wide transition-colors',
              mode === m
                ? 'border-accent bg-accent/15 text-accent'
                : 'border-border text-text-muted hover:text-text',
            )}
          >
            {m}
          </button>
        ))}
      </div>
    </div>
  )
}
