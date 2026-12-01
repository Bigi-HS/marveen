import { useMemo, useState } from 'react'
import { usePolling } from '@/hooks/usePolling'
import { useEventStream } from '@/hooks/useEventStream'
import { isAuthError } from '@/lib/auth-error'
import { visibleGraph } from '@/lib/graph'
import { AuthRequired } from '@/components/AuthRequired'
import { Skeleton } from '@/components/Skeleton'
import { EmptyState } from '@/components/EmptyState'
import { ForceDirectedGraph } from '@/components/ForceDirectedGraph'
import type { BrainGraphResponse } from '@/types/graph'

/**
 * Brain second-brain graph view (card 38e9a505). Read-only node-link graph of
 * the fleet's agents, recent memories and hot kanban cards + the relations
 * between them. Data comes from GET /api/graph/brain (server-side aggregated +
 * capped). Polls on a slow 60s backstop (the viz is heavy) and refetches when a
 * kanban/board SSE revision bumps -- there is no memory-tier SSE event, so a
 * memory change only lands on the next poll (documented fallback, GOTCHA #4).
 */
export function BrainPage() {
  const { revisions } = useEventStream()
  // No revisions.memory exists; combine the kanban/board signals as the best
  // available live trigger, backed by the 60s poll for memory-only changes.
  const refreshSignal = revisions.kanban + revisions.board
  const graph = usePolling<BrainGraphResponse>('/api/graph/brain', {
    refreshSignal,
    intervalMs: 60000,
  })

  const [showCold, setShowCold] = useState(false)
  const [search, setSearch] = useState('')

  const data = graph.data
  const { nodes, edges } = useMemo(
    () => (data ? visibleGraph(data.nodes, data.edges, showCold) : { nodes: [], edges: [] }),
    [data, showCold]
  )

  if (isAuthError(graph.error)) return <AuthRequired />

  if (graph.loading && !data) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-[62vh] max-h-[680px] w-full" />
      </div>
    )
  }

  if (graph.error && !data) {
    return (
      <EmptyState message="Az agy-graf nem toltheto be. Probaljuk ujra par masodperc mulva." />
    )
  }

  if (data && data.nodes.length === 0) {
    return <EmptyState message="Nincs megjelenitheto csomopont -- nincs friss emlek vagy aktiv kartya." />
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold uppercase tracking-wide text-text-muted">Agy</h2>
          {data && (
            <p className="text-xs text-text-muted">
              {data.stats.agent_count} agens · {data.stats.memory_count} emlek ·{' '}
              {data.stats.card_count} kartya · {data.stats.edge_count} kapcsolat
              {data.truncated && ' · top-N (levagva)'}
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Keres a csomopontokban..."
            className="rounded-lg border border-border bg-bg-surface px-3 py-1.5 text-sm text-text placeholder:text-text-muted/60 focus:border-accent focus:outline-none"
            aria-label="Keres a csomopontokban"
          />
          <label className="flex cursor-pointer items-center gap-1.5 text-xs text-text-muted">
            <input
              type="checkbox"
              checked={showCold}
              onChange={(e) => setShowCold(e.target.checked)}
              className="accent-accent"
            />
            Cold-emlekek
          </label>
        </div>
      </div>

      <Legend />

      {nodes.length === 0 ? (
        <EmptyState message="Minden csomopont elrejtve a jelenlegi szurokkel." />
      ) : (
        <ForceDirectedGraph nodes={nodes} edges={edges} search={search} />
      )}
    </div>
  )
}

/** Colour key for the node types + memory tiers. */
function Legend() {
  const items: Array<{ color: string; label: string }> = [
    { color: 'var(--primary)', label: 'Agens' },
    { color: 'var(--accent-glow)', label: 'Hot emlek' },
    { color: 'var(--accent)', label: 'Warm emlek' },
    { color: 'var(--brain-shared)', label: 'Shared emlek' },
    { color: 'var(--neutral)', label: 'Cold emlek' },
    { color: 'var(--status-in-progress)', label: 'Kartya' },
  ]
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1.5 text-xs text-text-muted">
      {items.map((it) => (
        <span key={it.label} className="inline-flex items-center gap-1.5">
          <span
            className="h-2.5 w-2.5 rounded-full"
            style={{ backgroundColor: it.color }}
          />
          {it.label}
        </span>
      ))}
    </div>
  )
}
