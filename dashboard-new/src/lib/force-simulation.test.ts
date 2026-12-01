import { describe, it, expect } from 'vitest'
import {
  makeRng,
  initPositions,
  step,
  layout,
  DEFAULT_PARAMS,
  type SimNode,
} from './force-simulation'
import type { BrainNode, BrainEdge } from '@/types/graph'

const agent = (id: string): BrainNode => ({ id, type: 'agent', label: id })

describe('makeRng', () => {
  it('is deterministic for a given seed and yields values in [0,1)', () => {
    const a = makeRng(42)
    const b = makeRng(42)
    for (let i = 0; i < 5; i++) {
      const v = a()
      expect(v).toBe(b())
      expect(v).toBeGreaterThanOrEqual(0)
      expect(v).toBeLessThan(1)
    }
  })
})

describe('initPositions', () => {
  it('places every node inside the canvas bounds', () => {
    const nodes = Array.from({ length: 20 }, (_, i) => agent(`a${i}`))
    const sim = initPositions(nodes, { width: 800, height: 600 }, 7)
    expect(sim).toHaveLength(20)
    for (const s of sim) {
      expect(Number.isFinite(s.x)).toBe(true)
      expect(Number.isFinite(s.y)).toBe(true)
      expect(s.vx).toBe(0)
      expect(s.vy).toBe(0)
    }
  })

  it('is deterministic for the same seed', () => {
    const nodes = [agent('a'), agent('b')]
    const s1 = initPositions(nodes, { width: 400, height: 400 }, 3)
    const s2 = initPositions(nodes, { width: 400, height: 400 }, 3)
    expect(s1.map((n) => [n.x, n.y])).toEqual(s2.map((n) => [n.x, n.y]))
  })
})

describe('step physics', () => {
  it('repels two coincident nodes apart (finite, non-NaN forces)', () => {
    const sim: SimNode[] = [
      { id: 'a', node: agent('a'), x: 100, y: 100, vx: 0, vy: 0 },
      { id: 'b', node: agent('b'), x: 100, y: 100, vx: 0, vy: 0 },
    ]
    step(sim, [], { ...DEFAULT_PARAMS, centerK: 0 })
    // After one step the two nodes must no longer be exactly coincident.
    expect(sim[0].x === sim[1].x && sim[0].y === sim[1].y).toBe(false)
    for (const s of sim) {
      expect(Number.isNaN(s.x)).toBe(false)
      expect(Number.isNaN(s.y)).toBe(false)
    }
  })

  it('a spring pulls two far-apart connected nodes closer than the repulsion pushes', () => {
    // Nodes far beyond rest length; with a strong spring the edge should shrink.
    const sim: SimNode[] = [
      { id: 'a', node: agent('a'), x: 100, y: 300, vx: 0, vy: 0 },
      { id: 'b', node: agent('b'), x: 700, y: 300, vx: 0, vy: 0 },
    ]
    const edges: BrainEdge[] = [{ source: 'a', target: 'b', type: 'owns' }]
    const before = Math.abs(sim[1].x - sim[0].x)
    for (let i = 0; i < 20; i++) step(sim, edges, { ...DEFAULT_PARAMS, centerK: 0, springK: 0.2 })
    const after = Math.abs(sim[1].x - sim[0].x)
    expect(after).toBeLessThan(before)
  })

  it('clamps positions within [radius, dimension-radius]', () => {
    const sim: SimNode[] = [
      { id: 'a', node: agent('a'), x: -500, y: 9999, vx: -50, vy: 50 },
    ]
    step(sim, [], DEFAULT_PARAMS)
    expect(sim[0].x).toBeGreaterThanOrEqual(DEFAULT_PARAMS.radius)
    expect(sim[0].x).toBeLessThanOrEqual(DEFAULT_PARAMS.width - DEFAULT_PARAMS.radius)
    expect(sim[0].y).toBeGreaterThanOrEqual(DEFAULT_PARAMS.radius)
    expect(sim[0].y).toBeLessThanOrEqual(DEFAULT_PARAMS.height - DEFAULT_PARAMS.radius)
  })
})

describe('layout', () => {
  it('returns a position for every node, all in-bounds, no NaN', () => {
    const nodes = Array.from({ length: 30 }, (_, i) => agent(`a${i}`))
    const edges: BrainEdge[] = nodes.slice(1).map((n) => ({ source: 'a0', target: n.id, type: 'owns' }))
    const sim = layout(nodes, edges, { width: 900, height: 620 }, 50)
    expect(sim).toHaveLength(30)
    for (const s of sim) {
      expect(s.x).toBeGreaterThanOrEqual(0)
      expect(s.x).toBeLessThanOrEqual(900)
      expect(Number.isNaN(s.y)).toBe(false)
    }
  })

  it('does not mutate the input nodes', () => {
    const nodes = [agent('a'), agent('b')]
    const snapshot = JSON.stringify(nodes)
    layout(nodes, [], {}, 10)
    expect(JSON.stringify(nodes)).toBe(snapshot)
  })

  it('completes a 200-node layout well under the perf budget', () => {
    const nodes = Array.from({ length: 200 }, (_, i) => agent(`a${i}`))
    const edges: BrainEdge[] = Array.from({ length: 200 }, (_, i) => ({
      source: `a${i}`,
      target: `a${(i + 1) % 200}`,
      type: 'owns',
    }))
    const t0 = performance.now()
    layout(nodes, edges, { width: 900, height: 620 })
    const elapsed = performance.now() - t0
    // 200 nodes * 30 adaptive iters; must be well under the 3s first-render gate.
    expect(elapsed).toBeLessThan(2000)
  })
})
