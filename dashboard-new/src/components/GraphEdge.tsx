import type { BrainEdge } from '@/types/graph'
import { edgeColor } from '@/lib/graph'

/**
 * One graph edge: a straight SVG line between two laid-out endpoints. Opacity is
 * driven by the edge weight (freshness) so a stale ownership edge reads fainter,
 * floored so it never fully disappears. Pure presentation, no interaction.
 */
export function GraphEdge({
  edge,
  x1,
  y1,
  x2,
  y2,
  dimmed,
}: {
  edge: BrainEdge
  x1: number
  y1: number
  x2: number
  y2: number
  dimmed: boolean
}) {
  const base = edge.weight ?? 0.6
  const opacity = dimmed ? 0.06 : Math.max(0.12, Math.min(0.9, base))
  return (
    <line
      x1={x1}
      y1={y1}
      x2={x2}
      y2={y2}
      stroke={edgeColor(edge)}
      strokeWidth={edge.type === 'shared-to' ? 1.5 : 1}
      strokeOpacity={opacity}
      strokeDasharray={edge.type === 'references' ? '4 3' : undefined}
    />
  )
}
