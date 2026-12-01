// Brain second-brain graph types (card 38e9a505). Mirrors the backend contract
// in src/web/routes/brain-graph.ts exactly. Read-only: no mutation shape exists.

import type { KanbanStatus, Priority } from './api'

export type MemoryCategory = 'hot' | 'warm' | 'cold' | 'shared'
export type GraphEdgeType = 'owns' | 'assigned' | 'references' | 'shared-to'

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
  type: GraphEdgeType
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
  truncated: boolean
}
