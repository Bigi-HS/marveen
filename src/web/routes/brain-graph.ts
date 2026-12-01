/**
 * GET /api/graph/brain -- read-only aggregation for the v2 dashboard "Brain"
 * second-brain graph view (card 38e9a505).
 *
 * Builds a node-link graph from noa.db: agents + recent memories + active/hot
 * kanban cards (nodes) and the ownership / assignment / card-reference /
 * shared-memory-hub relations between them (edges). STRICTLY read-only -- it
 * only ever SELECTs from the shared getNoaDb() connection, never mutates
 * (INV-2 / AC-G2). The single-writer invariant (Inv-P5-2) is unaffected.
 *
 * Node IDs are namespaced ('agent-', 'mem-', 'card-') so an agent_id can never
 * collide with a memory/card id in the edge graph (GOTCHA #1).
 */
import type Database from 'better-sqlite3'
import { getNoaDb } from '../../noa-db.js'
import { json } from '../http-helpers.js'
import type { RouteContext } from './types.js'

// ----- Caps (server-side, red-team AC11 node-cap / el-cap) --------------------
export const AGENT_CAP = 30
export const MEMORY_CAP = 50
export const CARD_CAP = 50
/** Hard ceiling on total nodes returned (prefer recent/hot first). */
export const NODE_CAP = 200
/** Per-shared-memory fan-out cap so the hub-and-spoke can't explode (GOTCHA #5). */
export const SHARED_FANOUT_CAP = 5
/** Memory recency window: last 30 days (seconds). */
export const MEMORY_WINDOW_SECONDS = 2_592_000

export type MemoryCategory = 'hot' | 'warm' | 'cold' | 'shared'
export type KanbanStatus = 'planned' | 'in_progress' | 'waiting' | 'done'
export type Priority = 'low' | 'normal' | 'high' | 'urgent'
export type EdgeType = 'owns' | 'assigned' | 'references' | 'shared-to'

export interface AgentNode {
  id: string
  type: 'agent'
  label: string
}
export interface MemoryNode {
  id: string
  type: 'memory'
  label: string
  category: MemoryCategory
  tier: string
  accessed_at: number
}
export interface CardNode {
  id: string
  type: 'kanban-card'
  label: string
  status: KanbanStatus | string
  priority: Priority | string
}
export type BrainNode = AgentNode | MemoryNode | CardNode

export interface BrainEdge {
  source: string
  target: string
  type: EdgeType
  weight?: number
}

export interface BrainGraphResponse {
  nodes: BrainNode[]
  edges: BrainEdge[]
  generated_at: number
  stats: {
    agent_count: number
    memory_count: number
    card_count: number
    edge_count: number
  }
  /** True when a cap clipped the result -- the client shows a "top N" note. */
  truncated: boolean
}

// ----- Raw row shapes (what the SELECTs return) -------------------------------
export interface AgentRow {
  agent_id: string
  display: string | null
}
export interface MemoryRow {
  id: number
  agent_id: string
  category: string
  content: string | null
  keywords: string | null
  accessed_at: number
}
export interface CardRow {
  id: string
  title: string | null
  description: string | null
  status: string
  priority: string
  assignee: string | null
}

const agentNodeId = (agentId: string): string => `agent-${agentId}`
const memNodeId = (memId: number): string => `mem-${memId}`
const cardNodeId = (cardId: string): string => `card-${cardId}`

/** 8-hex card-reference token (e.g. `38e9a505`) used across the fleet. */
const HEX8 = /\b[0-9a-f]{8}\b/g

/**
 * Freshness weight in (0,1] from an accessed_at epoch (seconds): 1.0 at now,
 * decaying linearly to ~0.2 at the edge of the 30-day window, floored so an old
 * edge never becomes fully invisible. Pure -> unit-testable.
 */
export function freshnessWeight(accessedAt: number, nowSeconds: number): number {
  const age = Math.max(0, nowSeconds - accessedAt)
  const frac = 1 - age / MEMORY_WINDOW_SECONDS
  return Math.max(0.2, Math.min(1, frac))
}

/** First 50 chars of content (or keywords, or a placeholder) + ellipsis. */
export function memoryLabel(content: string | null, keywords: string | null): string {
  const base = (content ?? '').trim()
  if (base) return base.length > 50 ? `${base.slice(0, 50)}...` : base
  const kw = (keywords ?? '').trim()
  return kw || '(empty)'
}

/**
 * Extract the set of 8-hex card-reference tokens from a card description. Used
 * to draw `references` edges from a card to any memory whose own id is... no --
 * memories use integer ids, so a card references ANOTHER card or an external id
 * by hex token. We only draw a `references` edge when the token matches a card
 * that is itself a node in the graph (avoids dangling edges to clipped nodes).
 */
export function extractHexRefs(description: string | null): Set<string> {
  const out = new Set<string>()
  if (!description) return out
  const matches = description.toLowerCase().match(HEX8)
  if (matches) for (const m of matches) out.add(m)
  return out
}

/**
 * Pure graph assembler. Takes the already-fetched rows and builds the capped
 * node+edge set deterministically. Separated from DB I/O so it is unit-testable
 * without a database (the perf-sensitive caps + edge dedup live here).
 */
export function buildBrainGraph(
  agents: AgentRow[],
  memories: MemoryRow[],
  cards: CardRow[],
  nowSeconds: number
): BrainGraphResponse {
  let truncated = false

  // Apply per-entity caps first (rows should already be ordered by the query).
  const agentRows = agents.slice(0, AGENT_CAP)
  if (agents.length > AGENT_CAP) truncated = true
  const memRows = memories.slice(0, MEMORY_CAP)
  if (memories.length > MEMORY_CAP) truncated = true
  const cardRows = cards.slice(0, CARD_CAP)
  if (cards.length > CARD_CAP) truncated = true

  const nodes: BrainNode[] = []
  const nodeIds = new Set<string>()
  const agentIdSet = new Set<string>()

  // Agents.
  for (const a of agentRows) {
    const id = agentNodeId(a.agent_id)
    nodes.push({ id, type: 'agent', label: a.display || a.agent_id })
    nodeIds.add(id)
    agentIdSet.add(a.agent_id)
  }

  // Memories (respecting the global NODE_CAP too).
  const memById = new Map<number, MemoryRow>()
  for (const m of memRows) {
    if (nodes.length >= NODE_CAP) {
      truncated = true
      break
    }
    const id = memNodeId(m.id)
    const category = (['hot', 'warm', 'cold', 'shared'].includes(m.category)
      ? m.category
      : 'cold') as MemoryCategory
    nodes.push({
      id,
      type: 'memory',
      label: memoryLabel(m.content, m.keywords),
      category,
      tier: category,
      accessed_at: m.accessed_at,
    })
    nodeIds.add(id)
    memById.set(m.id, m)
  }

  // Kanban cards.
  const cardIdToNode = new Map<string, string>()
  for (const c of cardRows) {
    if (nodes.length >= NODE_CAP) {
      truncated = true
      break
    }
    const id = cardNodeId(c.id)
    nodes.push({
      id,
      type: 'kanban-card',
      label: c.title || c.id,
      status: c.status,
      priority: c.priority,
    })
    nodeIds.add(id)
    cardIdToNode.set(c.id, id)
  }

  // ----- Edges ---------------------------------------------------------------
  // Dedup key so the same relation is never emitted twice.
  const edges: BrainEdge[] = []
  const seen = new Set<string>()
  const pushEdge = (e: BrainEdge): void => {
    // Only connect nodes that both exist in the (capped) node set -> no dangling.
    if (!nodeIds.has(e.source) || !nodeIds.has(e.target)) return
    const key = `${e.type}:${e.source}->${e.target}`
    if (seen.has(key)) return
    seen.add(key)
    edges.push(e)
  }

  // owns: agent -> memory (freshness weighted).
  for (const m of memById.values()) {
    pushEdge({
      source: agentNodeId(m.agent_id),
      target: memNodeId(m.id),
      type: 'owns',
      weight: freshnessWeight(m.accessed_at, nowSeconds),
    })
  }

  // assigned: card -> agent.
  for (const c of cardRows) {
    if (c.assignee) {
      pushEdge({ source: cardNodeId(c.id), target: agentNodeId(c.assignee), type: 'assigned' })
    }
  }

  // references: card -> card (8-hex token in description, when the referenced
  // card is itself a node). Self-reference skipped.
  for (const c of cardRows) {
    const refs = extractHexRefs(c.description)
    for (const ref of refs) {
      if (ref === c.id) continue
      const targetNode = cardIdToNode.get(ref)
      if (targetNode) {
        pushEdge({ source: cardNodeId(c.id), target: targetNode, type: 'references' })
      }
    }
  }

  // shared-to: each shared memory -> its top-N most-recent agents (hub-and-spoke,
  // fan-out capped so a shared node can't wire to the whole fleet). Agents are
  // already capped+ordered by recency from the query.
  const topAgents = agentRows.slice(0, SHARED_FANOUT_CAP).map((a) => a.agent_id)
  for (const m of memById.values()) {
    if (m.category !== 'shared') continue
    for (const agentId of topAgents) {
      pushEdge({ source: memNodeId(m.id), target: agentNodeId(agentId), type: 'shared-to' })
    }
  }

  const agent_count = nodes.filter((n) => n.type === 'agent').length
  const memory_count = nodes.filter((n) => n.type === 'memory').length
  const card_count = nodes.filter((n) => n.type === 'kanban-card').length

  return {
    nodes,
    edges,
    generated_at: nowSeconds,
    stats: {
      agent_count,
      memory_count,
      card_count,
      edge_count: edges.length,
    },
    truncated,
  }
}

// ----- DB reads (the only I/O; everything above is pure) ----------------------
function readAgents(db: Database.Database): AgentRow[] {
  return db
    .prepare(
      `SELECT agent_id, display
         FROM agents
        WHERE retired_at IS NULL
        ORDER BY created_at DESC
        LIMIT ?`
    )
    .all(AGENT_CAP) as AgentRow[]
}

function readMemories(db: Database.Database, nowSeconds: number): MemoryRow[] {
  const cutoff = nowSeconds - MEMORY_WINDOW_SECONDS
  return db
    .prepare(
      `SELECT id, agent_id, category, content, keywords, accessed_at
         FROM memories
        WHERE accessed_at > ?
        ORDER BY accessed_at DESC
        LIMIT ?`
    )
    .all(cutoff, MEMORY_CAP) as MemoryRow[]
}

function readCards(db: Database.Database): CardRow[] {
  return db
    .prepare(
      `SELECT id, title, description, status, priority, assignee
         FROM kanban_cards
        WHERE (status = 'in_progress' OR priority IN ('high','urgent'))
          AND archived_at IS NULL
        ORDER BY updated_at DESC
        LIMIT ?`
    )
    .all(CARD_CAP) as CardRow[]
}

/** Assemble the full graph from the live DB. Read-only. */
export function getBrainGraph(db: Database.Database = getNoaDb()): BrainGraphResponse {
  const nowSeconds = Math.floor(Date.now() / 1000)
  const agents = readAgents(db)
  const memories = readMemories(db, nowSeconds)
  const cards = readCards(db)
  return buildBrainGraph(agents, memories, cards, nowSeconds)
}

export async function tryHandleBrainGraph(ctx: RouteContext): Promise<boolean> {
  const { res, path, method } = ctx
  if (path === '/api/graph/brain' && method === 'GET') {
    json(res, getBrainGraph())
    return true
  }
  return false
}
