import { cn } from '@/lib/cn'
import { EmptyState } from '@/components/EmptyState'
import { MEMORY_TIERS, type MemoryItem, type MemoryTier } from '@/types/memory'
import { MEMORY_TIER_LABEL, MEMORY_TIER_STYLE } from '@/lib/memory'
import { MemoryCard } from './MemoryCard'

const KNOWN_TIERS = new Set<MemoryTier>(['hot', 'warm', 'cold', 'shared'])
function tierOf(category: string): MemoryTier {
  return KNOWN_TIERS.has(category as MemoryTier) ? (category as MemoryTier) : 'cold'
}

function Column({
  tier,
  items,
  nowMs,
  selectedId,
  onSelect,
}: {
  tier: MemoryTier
  items: MemoryItem[]
  nowMs: number
  selectedId: number | null
  onSelect: (item: MemoryItem) => void
}) {
  const style = MEMORY_TIER_STYLE[tier]
  return (
    <section className="flex min-w-0 flex-col gap-2">
      <header className="flex items-center justify-between px-1">
        <span className={cn('text-xs font-semibold uppercase tracking-wide', style.text)}>
          {MEMORY_TIER_LABEL[tier]}
        </span>
        <span className="font-mono text-[11px] text-text-muted">{items.length}</span>
      </header>
      {items.length === 0 ? (
        <EmptyState message="Nincs emlék" compact />
      ) : (
        <div className="flex flex-col gap-2">
          {items.map((m) => (
            <MemoryCard
              key={m.id}
              item={m}
              nowMs={nowMs}
              selected={selectedId === m.id}
              onSelect={onSelect}
            />
          ))}
        </div>
      )}
    </section>
  )
}

/**
 * Memory result layout (view plan §2). When no single tier is filtered, the
 * results group into tier columns (hot/warm/cold + shared), each ordered by the
 * server's accessed_at DESC. When a tier IS filtered OR a search is active, the
 * grouping collapses to a single flat timeline so matches read top-to-bottom.
 */
export function MemoryGrid({
  items,
  grouped,
  nowMs,
  selectedId,
  onSelect,
}: {
  items: MemoryItem[]
  /** Group into tier columns (true for the default browse view). */
  grouped: boolean
  nowMs: number
  selectedId: number | null
  onSelect: (item: MemoryItem) => void
}) {
  if (items.length === 0) {
    return <EmptyState message="Nincs találat a jelenlegi szűrőre." />
  }

  if (!grouped) {
    return (
      <div className="flex flex-col gap-2">
        {items.map((m) => (
          <MemoryCard
            key={m.id}
            item={m}
            nowMs={nowMs}
            selected={selectedId === m.id}
            onSelect={onSelect}
          />
        ))}
      </div>
    )
  }

  const byTier: Record<MemoryTier, MemoryItem[]> = { hot: [], warm: [], cold: [], shared: [] }
  for (const m of items) byTier[tierOf(m.category)].push(m)

  return (
    <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4">
      {MEMORY_TIERS.map((tier) => (
        <Column
          key={tier}
          tier={tier}
          items={byTier[tier]}
          nowMs={nowMs}
          selectedId={selectedId}
          onSelect={onSelect}
        />
      ))}
    </div>
  )
}
