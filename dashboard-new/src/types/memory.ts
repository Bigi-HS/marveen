// Types mirroring the read-only memory endpoints (src/web/routes/memories.ts).
// Hand-kept in sync with the backend payload. The browser view is READ-ONLY by
// design (spec §3.4 single-writer invariant): this file declares no write shape.
// Kept in a dedicated file (not types/api.ts) to keep the feature isolated.

/** Memory tier categories. EXACTLY mirrors MEMORY_CATEGORIES in memories.ts. */
export type MemoryTier = 'hot' | 'warm' | 'cold' | 'shared'

export const MEMORY_TIERS: readonly MemoryTier[] = ['hot', 'warm', 'cold', 'shared'] as const

/**
 * One memory row from GET /api/memories. The route handler strips `embedding`
 * to `undefined` (it never ships the BLOB) and appends two localized labels.
 * `access_scope != null` means the row is owner-scoped (owner-only).
 */
export interface MemoryItem {
  id: number
  agent_id: string
  category: MemoryTier | string
  content: string
  keywords: string | null
  topic_key: string | null
  access_scope: string | null
  source: string | null
  /** Always undefined on the wire (stripped server-side); kept for the shape. */
  embedding?: undefined
  /** Epoch SECONDS. */
  created_at: number
  /** Epoch SECONDS. */
  accessed_at: number
  /** Server-formatted Europe/Budapest timestamp (route lines 259-260). */
  created_label: string
  accessed_label: string
}

/** GET /api/memories/stats payload (getMemoryStats(), noa-memory.ts). */
export interface MemoryStats {
  total: number
  byTier: Partial<Record<MemoryTier, number>> & Record<string, number>
  byAgent: Record<string, number>
  withEmbedding: number
}

/** Search mode accepted by GET /api/memories?mode= (fts default, hybrid = vector). */
export type MemorySearchMode = 'fts' | 'hybrid'

export interface MemoryQuery {
  q: string
  tier: MemoryTier | 'all'
  agent: string
  mode: MemorySearchMode
}
