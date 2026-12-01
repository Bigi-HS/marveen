import { Database, Sparkles } from 'lucide-react'
import { cn } from '@/lib/cn'
import { MEMORY_TIERS, type MemoryStats as MemoryStatsData, type MemoryTier } from '@/types/memory'
import { MEMORY_TIER_LABEL, MEMORY_TIER_STYLE } from '@/lib/memory'

/**
 * Header stat row for the Memory browser (view plan §5): total memory count, a
 * per-tier breakdown, and a with-embedding gauge. Read-only, palette-token
 * styled (INV-3). Counts are server-computed (GET /api/memories/stats).
 */
export function MemoryStats({ stats }: { stats: MemoryStatsData }) {
  const embeddedPct = stats.total > 0 ? Math.round((stats.withEmbedding / stats.total) * 100) : 0

  return (
    <div className="surface-card rounded-xl border border-border p-4">
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
        <div className="flex items-center gap-3">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-accent/10 ring-1 ring-inset ring-accent/25">
            <Database className="h-5 w-5 text-accent" />
          </span>
          <div className="min-w-0">
            <div className="text-[1.75rem] font-semibold leading-none tabular-nums text-text font-mono">
              {stats.total}
            </div>
            <div className="mt-1 text-[10px] font-semibold uppercase tracking-[0.1em] text-text-muted">
              Összes emlék
            </div>
          </div>
        </div>

        {/* Per-tier breakdown */}
        <div className="flex flex-wrap items-center gap-2">
          {MEMORY_TIERS.map((tier: MemoryTier) => (
            <div
              key={tier}
              className={cn(
                'flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm',
                MEMORY_TIER_STYLE[tier].chip,
              )}
            >
              <span className="font-medium">{MEMORY_TIER_LABEL[tier]}</span>
              <span className="font-mono tabular-nums">{stats.byTier[tier] ?? 0}</span>
            </div>
          ))}
        </div>

        {/* With-embedding gauge */}
        <div className="flex items-center gap-3">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 ring-1 ring-inset ring-primary/25">
            <Sparkles className="h-5 w-5 text-primary" />
          </span>
          <div className="min-w-0">
            <div className="text-[1.75rem] font-semibold leading-none tabular-nums text-primary font-mono">
              {embeddedPct}%
            </div>
            <div className="mt-1 text-[10px] font-semibold uppercase tracking-[0.1em] text-text-muted">
              Beágyazva ({stats.withEmbedding}/{stats.total})
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
