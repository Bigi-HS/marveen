import { describe, it, expect } from 'vitest'
import {
  nodeColor,
  nodeRadius,
  edgeColor,
  isColdMemory,
  visibleGraph,
  matchesSearch,
} from './graph'
import type { BrainNode, BrainEdge, MemoryNode } from '@/types/graph'

const agent = (id: string, label = id): BrainNode => ({ id, type: 'agent', label })
const mem = (id: string, category: MemoryNode['category'], label = id): BrainNode => ({
  id,
  type: 'memory',
  label,
  category,
  tier: category,
  accessed_at: 0,
})
const card = (id: string, status: string, label = id): BrainNode => ({
  id,
  type: 'kanban-card',
  label,
  status,
  priority: 'high',
})

describe('nodeColor', () => {
  it('maps each node type / memory tier to a distinct token', () => {
    expect(nodeColor(agent('a'))).toBe('var(--primary)')
    expect(nodeColor(mem('m', 'hot'))).toBe('var(--accent-glow)')
    expect(nodeColor(mem('m', 'warm'))).toBe('var(--accent)')
    expect(nodeColor(mem('m', 'shared'))).toBe('var(--brain-shared)')
    expect(nodeColor(mem('m', 'cold'))).toBe('var(--neutral)')
    expect(nodeColor(card('c', 'in_progress'))).toBe('var(--status-in-progress)')
    expect(nodeColor(card('c', 'done'))).toBe('var(--status-done)')
    expect(nodeColor(card('c', 'planned'))).toBe('var(--status-planned)')
  })
})

describe('nodeRadius', () => {
  it('agents are largest, memories smallest', () => {
    expect(nodeRadius(agent('a'))).toBeGreaterThan(nodeRadius(card('c', 'planned')))
    expect(nodeRadius(card('c', 'planned'))).toBeGreaterThan(nodeRadius(mem('m', 'hot')))
  })
})

describe('edgeColor', () => {
  it('maps each edge type to a token', () => {
    const types: BrainEdge['type'][] = ['owns', 'assigned', 'references', 'shared-to']
    for (const type of types) {
      expect(edgeColor({ source: 'a', target: 'b', type })).toMatch(/^var\(--/)
    }
  })
})

describe('isColdMemory', () => {
  it('is true only for a cold-tier memory node', () => {
    expect(isColdMemory(mem('m', 'cold'))).toBe(true)
    expect(isColdMemory(mem('m', 'hot'))).toBe(false)
    expect(isColdMemory(agent('a'))).toBe(false)
  })
})

describe('visibleGraph', () => {
  it('passes everything through when showCold is true', () => {
    const nodes = [agent('a'), mem('m-cold', 'cold'), mem('m-hot', 'hot')]
    const edges: BrainEdge[] = [{ source: 'a', target: 'm-cold', type: 'owns' }]
    const out = visibleGraph(nodes, edges, true)
    expect(out.nodes).toHaveLength(3)
    expect(out.edges).toHaveLength(1)
  })

  it('drops cold nodes AND edges touching them when showCold is false', () => {
    const nodes = [agent('a'), mem('m-cold', 'cold'), mem('m-hot', 'hot')]
    const edges: BrainEdge[] = [
      { source: 'a', target: 'm-cold', type: 'owns' },
      { source: 'a', target: 'm-hot', type: 'owns' },
    ]
    const out = visibleGraph(nodes, edges, false)
    expect(out.nodes.map((n) => n.id).sort()).toEqual(['a', 'm-hot'])
    expect(out.edges).toHaveLength(1)
    expect(out.edges[0].target).toBe('m-hot')
  })
})

describe('matchesSearch', () => {
  it('matches label substring case-insensitively', () => {
    expect(matchesSearch(agent('noa', 'NoA agent'), 'noa')).toBe(true)
    expect(matchesSearch(agent('noa', 'NoA agent'), 'AGENT')).toBe(true)
  })
  it('matches on id too', () => {
    expect(matchesSearch(card('card-abc123', 'in_progress', 'title'), 'abc123')).toBe(true)
  })
  it('empty query matches nothing (no highlight state)', () => {
    expect(matchesSearch(agent('noa'), '')).toBe(false)
    expect(matchesSearch(agent('noa'), '   ')).toBe(false)
  })
})
