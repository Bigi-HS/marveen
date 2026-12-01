// Brain graph presentation helpers (card 38e9a505). Pure functions that map a
// node to its colour + radius and filter the visible node/edge set for the
// client-side cold-tier toggle and search highlight. Kept DOM-free for testing.

import type { BrainNode, BrainEdge, MemoryNode } from '@/types/graph'

/** Colour tokens (CSS vars from tokens.css) per node type / memory tier. */
export function nodeColor(node: BrainNode): string {
  if (node.type === 'agent') return 'var(--primary)'
  if (node.type === 'kanban-card') {
    const status = node.status
    if (status === 'in_progress') return 'var(--status-in-progress)'
    if (status === 'waiting') return 'var(--status-waiting)'
    if (status === 'done') return 'var(--status-done)'
    return 'var(--status-planned)'
  }
  // memory
  switch ((node as MemoryNode).category) {
    case 'hot':
      return 'var(--accent-glow)'
    case 'warm':
      return 'var(--accent)'
    case 'shared':
      return 'var(--brain-shared)'
    case 'cold':
    default:
      return 'var(--neutral)'
  }
}

/** Radius by type -- agents biggest (hubs), memories smallest. */
export function nodeRadius(node: BrainNode): number {
  if (node.type === 'agent') return 14
  if (node.type === 'kanban-card') return 10
  return 7
}

export function edgeColor(edge: BrainEdge): string {
  switch (edge.type) {
    case 'owns':
      return 'var(--accent)'
    case 'assigned':
      return 'var(--primary)'
    case 'references':
      return 'var(--neutral)'
    case 'shared-to':
      return 'var(--brain-shared)'
  }
}

/** A cold-tier memory node, which the default view hides. */
export function isColdMemory(node: BrainNode): boolean {
  return node.type === 'memory' && (node as MemoryNode).category === 'cold'
}

/**
 * Filter the graph for display. When `showCold` is false, cold-tier memory
 * nodes AND any edge touching them are dropped (client-side only -- the server
 * never filters cold, GOTCHA #10). Returns the surviving node/edge sets.
 */
export function visibleGraph(
  nodes: BrainNode[],
  edges: BrainEdge[],
  showCold: boolean
): { nodes: BrainNode[]; edges: BrainEdge[] } {
  if (showCold) return { nodes, edges }
  const keptNodes = nodes.filter((n) => !isColdMemory(n))
  const keptIds = new Set(keptNodes.map((n) => n.id))
  const keptEdges = edges.filter((e) => keptIds.has(e.source) && keptIds.has(e.target))
  return { nodes: keptNodes, edges: keptEdges }
}

/**
 * Case-insensitive substring match on a node's label (and id) for the search
 * highlight. Empty query matches nothing (no highlight state).
 */
export function matchesSearch(node: BrainNode, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return false
  return node.label.toLowerCase().includes(q) || node.id.toLowerCase().includes(q)
}
