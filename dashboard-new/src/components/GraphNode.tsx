import type { BrainNode } from '@/types/graph'
import { nodeColor, nodeRadius } from '@/lib/graph'

/**
 * One graph node: an SVG circle + a short label. Click selects it (read-only
 * inspect, no mutation). `highlighted` (search match) draws a ring; `dimmed`
 * fades non-matches so a search focuses attention without hiding structure.
 */
export function GraphNode({
  node,
  x,
  y,
  highlighted,
  dimmed,
  selected,
  onSelect,
}: {
  node: BrainNode
  x: number
  y: number
  highlighted: boolean
  dimmed: boolean
  selected: boolean
  onSelect: (node: BrainNode) => void
}) {
  const r = nodeRadius(node)
  const color = nodeColor(node)
  const label = node.label.length > 22 ? `${node.label.slice(0, 22)}...` : node.label

  return (
    <g
      transform={`translate(${x},${y})`}
      className="cursor-pointer"
      opacity={dimmed ? 0.25 : 1}
      onClick={(e) => {
        e.stopPropagation()
        onSelect(node)
      }}
      role="button"
      tabIndex={0}
      aria-label={`${node.type}: ${node.label}`}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onSelect(node)
        }
      }}
    >
      {(highlighted || selected) && (
        <circle r={r + 4} fill="none" stroke="var(--accent-glow)" strokeWidth={2} />
      )}
      <circle r={r} fill={color} stroke="var(--bg-deep)" strokeWidth={1.5} />
      <text
        x={0}
        y={r + 11}
        textAnchor="middle"
        className="pointer-events-none select-none fill-text-muted text-[9px]"
      >
        {label}
      </text>
    </g>
  )
}
