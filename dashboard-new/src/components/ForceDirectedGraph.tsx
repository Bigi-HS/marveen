import { useMemo, useRef, useState } from 'react'
import type { BrainNode, BrainEdge } from '@/types/graph'
import { layout, type SimNode } from '@/lib/force-simulation'
import { matchesSearch, nodeColor } from '@/lib/graph'
import { GraphNode } from './GraphNode'
import { GraphEdge } from './GraphEdge'

const WIDTH = 900
const HEIGHT = 620
/** Visible-edge cap so a dense graph never renders thousands of lines (perf). */
const EDGE_RENDER_CAP = 300

interface ViewBox {
  x: number
  y: number
  w: number
  h: number
}

const INITIAL_VIEW: ViewBox = { x: 0, y: 0, w: WIDTH, h: HEIGHT }

/**
 * Read-only force-directed node-link graph (card 38e9a505). Lays the graph out
 * once (batched, capped iterations) via the hand-rolled simulation, renders
 * SVG primitives, and supports pan/zoom + a click-to-inspect drawer. No
 * drag-to-edit, no write-back (INV-2). The layout memo only recomputes when the
 * node/edge identity set changes, so a search/toggle never re-runs physics.
 */
export function ForceDirectedGraph({
  nodes,
  edges,
  search,
}: {
  nodes: BrainNode[]
  edges: BrainEdge[]
  search: string
}) {
  const [selected, setSelected] = useState<BrainNode | null>(null)
  const [view, setView] = useState<ViewBox>(INITIAL_VIEW)
  const panRef = useRef<{ x: number; y: number; vx: number; vy: number } | null>(null)

  // Layout key: recompute physics only when the set of ids actually changes.
  const layoutKey = useMemo(
    () => nodes.map((n) => n.id).join('|') + '::' + edges.map((e) => `${e.source}>${e.target}`).join('|'),
    [nodes, edges]
  )
  const sim = useMemo<SimNode[]>(
    () => layout(nodes, edges, { width: WIDTH, height: HEIGHT }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [layoutKey]
  )
  const posById = useMemo(() => new Map(sim.map((s) => [s.id, s])), [sim])

  const renderedEdges = edges.slice(0, EDGE_RENDER_CAP)
  const edgeOverflow = edges.length - renderedEdges.length

  const searching = search.trim().length > 0

  // --- pan + zoom (pure viewBox math, no physics) ---
  const onWheel = (e: React.WheelEvent): void => {
    e.preventDefault()
    const factor = e.deltaY > 0 ? 1.1 : 0.9
    setView((v) => {
      const nw = Math.max(200, Math.min(WIDTH * 3, v.w * factor))
      const nh = nw * (HEIGHT / WIDTH)
      // Zoom toward centre of current view.
      const cx = v.x + v.w / 2
      const cy = v.y + v.h / 2
      return { x: cx - nw / 2, y: cy - nh / 2, w: nw, h: nh }
    })
  }
  const onPointerDown = (e: React.PointerEvent): void => {
    ;(e.target as Element).setPointerCapture?.(e.pointerId)
    panRef.current = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y }
  }
  const onPointerMove = (e: React.PointerEvent): void => {
    const p = panRef.current
    if (!p) return
    const scale = view.w / WIDTH
    setView((v) => ({
      ...v,
      x: p.vx - (e.clientX - p.x) * scale,
      y: p.vy - (e.clientY - p.y) * scale,
    }))
  }
  const onPointerUp = (): void => {
    panRef.current = null
  }

  return (
    <div className="relative">
      <svg
        viewBox={`${view.x} ${view.y} ${view.w} ${view.h}`}
        className="surface-card h-[62vh] max-h-[680px] w-full touch-none rounded-2xl border border-border"
        role="img"
        aria-label="Agy-graf: agensek, emlekek es kanban-kartyak kapcsolati halozata"
        onWheel={onWheel}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerLeave={onPointerUp}
        onClick={() => setSelected(null)}
      >
        <g>
          {renderedEdges.map((e, i) => {
            const s = posById.get(e.source)
            const t = posById.get(e.target)
            if (!s || !t) return null
            const dimmed =
              searching && !(matchesSearch(s.node, search) || matchesSearch(t.node, search))
            return (
              <GraphEdge
                key={`${e.type}-${e.source}-${e.target}-${i}`}
                edge={e}
                x1={s.x}
                y1={s.y}
                x2={t.x}
                y2={t.y}
                dimmed={dimmed}
              />
            )
          })}
        </g>
        <g>
          {sim.map((s) => {
            const highlighted = searching && matchesSearch(s.node, search)
            const dimmed = searching && !highlighted
            return (
              <GraphNode
                key={s.id}
                node={s.node}
                x={s.x}
                y={s.y}
                highlighted={highlighted}
                dimmed={dimmed}
                selected={selected?.id === s.id}
                onSelect={setSelected}
              />
            )
          })}
        </g>
      </svg>

      {edgeOverflow > 0 && (
        <p className="mt-1 text-xs text-text-muted">
          {renderedEdges.length} el latszik, tovabbi {edgeOverflow} elrejtve (teljesitmeny-korlat).
        </p>
      )}

      {selected && <InspectDrawer node={selected} onClose={() => setSelected(null)} />}
    </div>
  )
}

/** Read-only inspect panel for a clicked node. Shows type-specific detail. */
function InspectDrawer({ node, onClose }: { node: BrainNode; onClose: () => void }) {
  return (
    <aside className="surface-card absolute right-2 top-2 z-10 w-72 max-w-[85%] rounded-xl border border-border p-4 shadow-glow">
      <div className="mb-2 flex items-start justify-between gap-2">
        <span
          className="inline-flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-text-muted"
        >
          <span
            className="h-2.5 w-2.5 shrink-0 rounded-full"
            style={{ backgroundColor: nodeColor(node) }}
          />
          {node.type === 'kanban-card' ? 'Kanban-kartya' : node.type === 'memory' ? 'Emlek' : 'Agens'}
        </span>
        <button
          type="button"
          onClick={onClose}
          className="text-text-muted hover:text-text"
          aria-label="Bezaras"
        >
          ×
        </button>
      </div>
      <p className="mb-2 break-words text-sm text-text">{node.label}</p>
      {node.type === 'memory' && (
        <dl className="space-y-1 text-xs text-text-muted">
          <div className="flex justify-between gap-2">
            <dt>Reteg</dt>
            <dd className="text-text">{node.category}</dd>
          </div>
          <div className="flex justify-between gap-2">
            <dt>Utolso eleres</dt>
            <dd className="text-text">
              {new Date(node.accessed_at * 1000).toLocaleString('hu-HU')}
            </dd>
          </div>
        </dl>
      )}
      {node.type === 'kanban-card' && (
        <dl className="space-y-1 text-xs text-text-muted">
          <div className="flex justify-between gap-2">
            <dt>Allapot</dt>
            <dd className="text-text">{node.status}</dd>
          </div>
          <div className="flex justify-between gap-2">
            <dt>Prioritas</dt>
            <dd className="text-text">{node.priority}</dd>
          </div>
        </dl>
      )}
      <p className="mt-3 text-[10px] text-text-muted/70">Csak olvashato nezet.</p>
    </aside>
  )
}
