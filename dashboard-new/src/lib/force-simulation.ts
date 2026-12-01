// Hand-rolled force-directed layout (card 38e9a505). No d3 dependency -- the
// contract prefers a hand-rolled SVG layout over adding a heavy dep. The physics
// is a classic spring/repulsion/centering model run for a bounded number of
// iterations so first render stays under the <3s / 200-node perf gate (Inv-P5-4).
//
// Everything here is PURE given its inputs (deterministic when seeded) so the
// spring-distance / repulsion / clamp behaviour is unit-testable without a DOM.

import type { BrainNode, BrainEdge } from '@/types/graph'

export interface SimNode {
  id: string
  node: BrainNode
  x: number
  y: number
  vx: number
  vy: number
}

export interface SimParams {
  width: number
  height: number
  /** Repulsion strength between every pair of nodes (Coulomb-like). */
  charge: number
  /** Natural spring rest length for a connected edge. */
  springLength: number
  /** Spring stiffness (Hooke). */
  springK: number
  /** Velocity decay per step (friction). */
  friction: number
  /** Pull toward the canvas centre so the graph never drifts off-screen. */
  centerK: number
  /** Node radius used for the margin clamp. */
  radius: number
}

export const DEFAULT_PARAMS: SimParams = {
  width: 800,
  height: 600,
  charge: 3000,
  springLength: 90,
  springK: 0.02,
  friction: 0.85,
  centerK: 0.01,
  radius: 14,
}

/**
 * A tiny deterministic PRNG (mulberry32) so initial placement is reproducible in
 * tests and stable across renders of the same graph (no layout jump on refetch
 * of identical data).
 */
export function makeRng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Place nodes on a seeded ring + jitter so the first frame is well-separated. */
export function initPositions(
  nodes: BrainNode[],
  params: Pick<SimParams, 'width' | 'height'>,
  seed = 1
): SimNode[] {
  const rng = makeRng(seed)
  const cx = params.width / 2
  const cy = params.height / 2
  const ringR = Math.min(params.width, params.height) * 0.35
  return nodes.map((node, i) => {
    const angle = (i / Math.max(1, nodes.length)) * Math.PI * 2
    const jitter = (rng() - 0.5) * ringR * 0.4
    return {
      id: node.id,
      node,
      x: cx + Math.cos(angle) * (ringR + jitter),
      y: cy + Math.sin(angle) * (ringR + jitter),
      vx: 0,
      vy: 0,
    }
  })
}

/**
 * Advance the simulation by ONE step in place. Separated from the iteration loop
 * so a caller can either batch (layout()) or animate (one step per rAF frame).
 * O(n^2) repulsion; acceptable at the 200-node cap (~40k pairwise ops/step).
 */
export function step(sim: SimNode[], edges: BrainEdge[], params: SimParams): void {
  const { charge, springLength, springK, friction, centerK, width, height, radius } = params
  const byId = new Map(sim.map((s) => [s.id, s]))

  // Repulsion (every unordered pair once).
  for (let i = 0; i < sim.length; i++) {
    const a = sim[i]
    for (let j = i + 1; j < sim.length; j++) {
      const b = sim[j]
      let dx = a.x - b.x
      let dy = a.y - b.y
      let d2 = dx * dx + dy * dy
      if (d2 < 0.01) {
        // Coincident: nudge apart deterministically so the force is finite.
        dx = (i - j) || 1
        dy = 1
        d2 = dx * dx + dy * dy
      }
      const force = charge / d2
      const d = Math.sqrt(d2)
      const fx = (dx / d) * force
      const fy = (dy / d) * force
      a.vx += fx
      a.vy += fy
      b.vx -= fx
      b.vy -= fy
    }
  }

  // Springs (edges pull toward rest length).
  for (const e of edges) {
    const s = byId.get(e.source)
    const t = byId.get(e.target)
    if (!s || !t) continue
    const dx = t.x - s.x
    const dy = t.y - s.y
    const d = Math.sqrt(dx * dx + dy * dy) || 0.01
    const displacement = d - springLength
    const f = springK * displacement
    const fx = (dx / d) * f
    const fy = (dy / d) * f
    s.vx += fx
    s.vy += fy
    t.vx -= fx
    t.vy -= fy
  }

  // Centering + integrate + friction + clamp to bounds.
  const cx = width / 2
  const cy = height / 2
  for (const n of sim) {
    n.vx += (cx - n.x) * centerK
    n.vy += (cy - n.y) * centerK
    n.vx *= friction
    n.vy *= friction
    n.x += n.vx
    n.y += n.vy
    n.x = Math.max(radius, Math.min(width - radius, n.x))
    n.y = Math.max(radius, Math.min(height - radius, n.y))
  }
}

/**
 * Run the full batched layout: init positions then `iterations` steps. Returns a
 * fresh SimNode[] (does not mutate the input). Capped iterations keep the first
 * render fast (perf gate Inv-P5-4). Deterministic for a given seed+input.
 */
export function layout(
  nodes: BrainNode[],
  edges: BrainEdge[],
  params: Partial<SimParams> = {},
  iterations = 50,
  seed = 1
): SimNode[] {
  const p: SimParams = { ...DEFAULT_PARAMS, ...params }
  const sim = initPositions(nodes, p, seed)
  // Adaptive: above the comfortable size, trim iterations to protect the gate.
  const iters = nodes.length > 120 ? Math.min(iterations, 30) : iterations
  for (let i = 0; i < iters; i++) step(sim, edges, p)
  return sim
}
