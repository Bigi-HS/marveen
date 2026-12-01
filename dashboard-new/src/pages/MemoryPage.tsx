import { useEffect, useMemo, useState } from 'react'
import { usePolling } from '@/hooks/usePolling'
import { isAuthError } from '@/lib/auth-error'
import { AuthRequired } from '@/components/AuthRequired'
import { Skeleton } from '@/components/Skeleton'
import { EmptyState } from '@/components/EmptyState'
import { buildMemoryQueryString } from '@/lib/memory'
import { MemoryStats } from '@/components/memory/MemoryStats'
import { MemorySearch, type TierFilter } from '@/components/memory/MemorySearch'
import { MemoryGrid } from '@/components/memory/MemoryGrid'
import { MemoryDrawer } from '@/components/memory/MemoryDrawer'
import type { MemoryItem, MemorySearchMode, MemoryStats as MemoryStatsData } from '@/types/memory'

const DEBOUNCE_MS = 300

/**
 * Memory browser (card 38e9a505, view plan §1). A read-only browse/audit tool:
 * tier filter, keyword search, and a tier-column grid that drills into a full
 * memory drawer. Plain polling only -- SSE does NOT carry memory changes
 * (spec §5 / gotcha 7), so a 30s backstop poll is the refresh path. Write is
 * forbidden in the UI by design (spec §3.4 single-writer invariant).
 */
export function MemoryPage() {
  // Filter state (parent-owned; MemorySearch is fully controlled).
  const [qInput, setQInput] = useState('')
  const [q, setQ] = useState('') // debounced value that actually hits the API
  const [tier, setTier] = useState<TierFilter>('all')
  const [mode, setMode] = useState<MemorySearchMode>('fts')
  const [selected, setSelected] = useState<MemoryItem | null>(null)

  // Debounce the keyword box so a refetch does not fire on every keystroke.
  useEffect(() => {
    const id = setTimeout(() => setQ(qInput.trim()), DEBOUNCE_MS)
    return () => clearTimeout(id)
  }, [qInput])

  const listPath = useMemo(
    () => buildMemoryQueryString({ q, tier, mode }, 150),
    [q, tier, mode],
  )

  // The list refetches whenever the derived path changes (filter change).
  const list = usePolling<MemoryItem[]>(listPath)
  // Stats header: independent, slow backstop poll.
  const stats = usePolling<MemoryStatsData>('/api/memories/stats')

  if (isAuthError(list.error) || isAuthError(stats.error)) return <AuthRequired />

  const items = list.data ?? []
  // Default browse (no query, no tier filter) -> group into tier columns.
  const grouped = !q && tier === 'all'

  return (
    <div className="space-y-4">
      {/* Header stats */}
      {stats.data ? (
        <MemoryStats stats={stats.data} />
      ) : stats.loading ? (
        <Skeleton className="h-20 w-full" />
      ) : null}

      {/* Filter controls */}
      <MemorySearch
        q={qInput}
        tier={tier}
        mode={mode}
        onQ={setQInput}
        onTier={setTier}
        onMode={setMode}
      />

      {/* Result grid / timeline */}
      {list.loading && !list.data ? (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4">
          {Array.from({ length: 8 }).map((_, i) => (
            <Skeleton key={i} className="h-28 w-full" />
          ))}
        </div>
      ) : list.error && !list.data ? (
        <EmptyState message="Az emlékek most nem elérhetők." />
      ) : (
        <MemoryGrid
          items={items}
          grouped={grouped}
          nowMs={Date.now()}
          selectedId={selected?.id ?? null}
          onSelect={setSelected}
        />
      )}

      <MemoryDrawer item={selected} onClose={() => setSelected(null)} />
    </div>
  )
}
