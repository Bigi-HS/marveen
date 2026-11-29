// Response shapes of the existing :3420 backend. Hand-typed from the route
// handlers (src/web/routes/*.ts + src/db.ts) -- the new UI only READS these in
// F0+F1, never mutates. Timestamps: kanban + messages are epoch SECONDS; the
// health *Ts fields are epoch MILLISECONDS (noted per field).

/** GET /api/agents -- canonical agent roster. */
export interface AgentSummary {
  name: string
  displayName: string
  description: string
  model: string
  activeModel: string | null
  running: boolean
  hasAvatar: boolean
  status: 'configured' | 'draft'
  contextPercent: number | null
}

/** Derived live status (per AC-F0-4), normalised from the health board. */
export type AgentLiveStatus = 'idle' | 'busy' | 'offline' | 'error' | 'unknown'

/**
 * Boss-spec 5-state work status for the corner KOR indicator (card 8c823cdc).
 * Sourced from GET /api/agents/status (dave poller, contract 2026-09-28).
 */
export type AgentWorkStatus = 'WORKING' | 'RECEIVED' | 'ERROR' | 'NO-TOKEN' | 'IDLE-OK'

/** Single entry from GET /api/agents/status. */
export interface AgentWorkStatusEntry {
  agent_id: string
  /** Never 'NO-TOKEN' when token_data_fresh=false -- poller guarantees stale-guard. */
  status: AgentWorkStatus
  status_reason: string
  last_updated: string
  keepalive_age_s: number
  token_data_fresh: boolean
}

export interface AgentWorkStatusResponse {
  agents: AgentWorkStatusEntry[]
  computed_at: string
}

/** GET /api/agents/health -- fleet health board (one record per agent). */
export interface AgentHealth {
  name: string
  isMain: boolean
  alive: boolean
  /** epoch MILLISECONDS, last produced output, or null */
  lastProgressTs: number | null
  /** epoch MILLISECONDS, last channel ingestion, or null */
  lastInboundTs: number | null
  status: 'stopped' | 'idle' | 'active' | 'stalled'
}

export type KanbanStatus = 'planned' | 'in_progress' | 'waiting' | 'done'
export type Priority = 'low' | 'normal' | 'high' | 'urgent'

/** GET /api/kanban -- card rows (epoch SECONDS timestamps). */
export interface KanbanCard {
  id: string
  seq?: number
  title: string
  description: string | null
  status: KanbanStatus | 'someday'
  assignee: string | null
  priority: Priority
  project: string | null
  /** Immutable taxonomy code `PREFIX-NNN` (e.g. `ENG-042`), or null when the card
   *  has no project. Assigned server-side at create (card cf0d1bfe S2). */
  code: string | null
  /** Derived, display-only `<PROJECT>-<id>` label (e.g. `DASH-8c823cdc`), card
   *  d24f63f0. Computed server-side from project + id (deriveCardLabel); NOT a
   *  stored column. Optional because an older API response may omit it -- the
   *  client falls back to deriveCardLabel(project, id). Empty project -> UNSORTED-<id>. */
  label?: string
  parent_id: string | null
  due_date: number | null
  created_at: number
  updated_at: number
  dispatched_at: number | null
  /** Epoch-seconds of last meaningful movement (status/assignee change). NULL = unmeasured. */
  last_moved: number | null
  /** Fine-grained attention rank 1-10 (card 65afc67e). NULL for icebox cards. */
  priority_score: number | null
  /** Epoch-seconds until which this card is intentionally parked (fc574fb3). NULL = not set. */
  parked_until?: number | null
  /** Non-zero when awaiting a Boss decision (fc574fb3). */
  boss_waiting?: number
}

/** GET /api/messages?limit=N -- inter-agent activity (epoch SECONDS). */
export interface AgentMessage {
  id: number
  from_agent: string
  to_agent: string
  content: string
  status: 'pending' | 'delivered' | 'done' | 'failed'
  priority: Priority
  created_at: number
  delivered_at: number | null
}

/** View model produced by joining the roster with the health board. */
export interface AgentGridItem {
  name: string
  displayName: string
  status: AgentLiveStatus
  /** epoch MILLISECONDS, or null when never active */
  lastActiveTs: number | null
  hasAvatar: boolean
  isMain: boolean
  /** Boss-spec work status for corner KOR dot (card 8c823cdc). Absent until poller lands. */
  workStatus?: AgentWorkStatus
  /** Human-readable reason for workStatus (tooltip). Non-null when workStatus present. */
  statusReason?: string
  /** ISO timestamp of last workStatus update. */
  statusLastUpdated?: string
}

/**
 * GET /api/tool-log -- recent tool-call log rows (card 229a9000 hook-event relay).
 * Timestamps are epoch SECONDS; `success` is a 0|1 int (SQLite boolean).
 */
export interface ToolCallEvent {
  id: number
  session_id: string
  tool_name: string
  input_summary: string | null
  success: number
  created_at: number
}
