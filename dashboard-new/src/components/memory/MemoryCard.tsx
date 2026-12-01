import { Lock } from 'lucide-react'
import { cn } from '@/lib/cn'
import { relativeTime, secToMs, truncate } from '@/lib/format'
import { agentDisplayName } from '@/lib/display-name'
import { MEMORY_TIER_STYLE, splitKeywords } from '@/lib/memory'
import type { MemoryItem, MemoryTier } from '@/types/memory'

const KNOWN_TIERS = new Set<MemoryTier>(['hot', 'warm', 'cold', 'shared'])

function tierOf(category: string): MemoryTier {
  return KNOWN_TIERS.has(category as MemoryTier) ? (category as MemoryTier) : 'cold'
}

/**
 * One memory row (view plan §3): a left tier-rail, agent badge, keyword chips, a
 * content preview, and the accessed-time label. An owner-scoped row (access_scope
 * != null) shows a lakat. An embedded row shows a faint dot. Click selects it for
 * the drawer. Read-only -- no mutation affordance.
 */
export function MemoryCard({
  item,
  nowMs,
  selected,
  onSelect,
}: {
  item: MemoryItem
  nowMs: number
  selected: boolean
  onSelect: (item: MemoryItem) => void
}) {
  const tier = tierOf(item.category)
  const style = MEMORY_TIER_STYLE[tier]
  const keywords = splitKeywords(item.keywords).slice(0, 4)
  const agentName = agentDisplayName(item.agent_id) ?? item.agent_id

  return (
    <button
      type="button"
      onClick={() => onSelect(item)}
      className={cn(
        'group surface-card relative w-full overflow-hidden rounded-lg border border-border p-3 pl-4 text-left',
        'transition-all duration-150 hover:-translate-y-0.5 hover:border-accent/40',
        'before:absolute before:inset-y-0 before:left-0 before:w-1 before:content-[""]',
        style.rail,
        selected && 'border-accent/60 ring-1 ring-accent/40',
      )}
    >
      <div className="flex items-center gap-2">
        <span className="truncate text-xs font-semibold text-text">{agentName}</span>
        {item.access_scope != null && (
          <span title={`Csak a tulajdonosé (${item.access_scope})`} className="shrink-0">
            <Lock className="h-3 w-3 text-text-muted" />
          </span>
        )}
        {item.embedding === undefined && item.topic_key && (
          <span className="truncate font-mono text-[10px] text-text-muted">{item.topic_key}</span>
        )}
        <span className="ml-auto shrink-0 font-mono text-[10px] text-text-muted">
          {relativeTime(secToMs(item.accessed_at), nowMs)}
        </span>
      </div>

      <p className="mt-1.5 text-sm leading-snug text-text">{truncate(item.content, 160)}</p>

      {keywords.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1">
          {keywords.map((k) => (
            <span
              key={k}
              className="rounded bg-bg-elevated/70 px-1.5 py-0.5 font-mono text-[10px] text-text-muted"
            >
              {k}
            </span>
          ))}
        </div>
      )}
    </button>
  )
}
