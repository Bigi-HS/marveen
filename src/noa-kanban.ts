import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { getNoaDb } from './noa-db.js'
import { emitDashboardEvent, type DashboardEvent } from './event-bus.js'
import { MAIN_AGENT_ID, OWNER_NAME, BOT_NAME } from './config.js'
import { listAgentNames } from './web/agent-config.js'
import {
  classifyCardIntake,
  contentFingerprint,
  isWeakeningVerdict,
  INTAKE_VERDICTS,
  type IntakeResult,
  type IntakeVerdict,
} from './web/intake-triage.js'
import { resolveKanbanDispatchTarget } from './kanban-dispatch.js'
import { logger } from './logger.js'

// ---------------------------------------------------------------------------
// Transaction-aware event buffering (mirrors db.ts runInTransaction pattern)
// ---------------------------------------------------------------------------

let txEventBuffer: DashboardEvent[] | null = null

function emitOrDefer(event: DashboardEvent): void {
  if (txEventBuffer) txEventBuffer.push(event)
  else emitDashboardEvent(event)
}

export function runInTransaction<T>(fn: () => T): T {
  if (txEventBuffer) return getNoaDb().transaction(fn)() // nested: outer owns the buffer
  txEventBuffer = []
  try {
    const result = getNoaDb().transaction(fn)()
    const buffered = txEventBuffer
    txEventBuffer = null
    for (const e of buffered) emitDashboardEvent(e)
    return result
  } catch (err) {
    txEventBuffer = null
    throw err
  }
}

// ---------------------------------------------------------------------------
// Error types
// ---------------------------------------------------------------------------

export class InvalidStatusError extends Error {
  constructor(status: string) {
    super(`'${status}' is not a valid board column id`)
    this.name = 'InvalidStatusError'
  }
}

export class InvalidTransitionError extends Error {
  constructor(from: string, to: string) {
    super(`Transition from '${from}' to '${to}' is not allowed`)
    this.name = 'InvalidTransitionError'
  }
}

export class InvalidSortOrderError extends Error {
  constructor(sortOrder: number) {
    super(`sort_order must be a positive number, got ${sortOrder}`)
    this.name = 'InvalidSortOrderError'
  }
}

export class InvalidPriorityScoreError extends Error {
  constructor(score: unknown) {
    super(`priority_score must be an integer 1-10, got ${String(score)}`)
    this.name = 'InvalidPriorityScoreError'
  }
}

export class CrossColumnReorderError extends Error {
  constructor() {
    super('All cards in reorderCards must belong to the same status column')
    this.name = 'CrossColumnReorderError'
  }
}

export class ParentNotFoundError extends Error {
  constructor(parentId: string) {
    super(`Parent card '${parentId}' not found or is archived`)
    this.name = 'ParentNotFoundError'
  }
}

export class DependencyNotFoundError extends Error {
  constructor(dependsOn: string) {
    super(`Dependency card '${dependsOn}' not found or is archived`)
    this.name = 'DependencyNotFoundError'
  }
}

export class SelfDependencyError extends Error {
  constructor(id: string) {
    super(`Card '${id}' cannot depend on itself`)
    this.name = 'SelfDependencyError'
  }
}

export class HasActiveChildrenError extends Error {
  constructor(id: string) {
    super(`Card '${id}' has active (non-done/archived) children`)
    this.name = 'HasActiveChildrenError'
  }
}

export class ColumnNotEmptyError extends Error {
  constructor(id: string) {
    super(`Column '${id}' has active cards and cannot be deleted`)
    this.name = 'ColumnNotEmptyError'
  }
}

export class BuiltinColumnError extends Error {
  constructor(id: string) {
    super(`Column '${id}' is a built-in column and cannot be deleted`)
    this.name = 'BuiltinColumnError'
  }
}

export class InvalidProjectError extends Error {
  constructor(project: unknown) {
    super(
      `Invalid project ${JSON.stringify(project)}. ` +
      `Must be one of the canonical taxonomy prefixes: ${CARD_PROJECTS.join(', ')}`
    )
    this.name = 'InvalidProjectError'
  }
}

// ---------------------------------------------------------------------------
// Project taxonomy (card cf0d1bfe, validation slice)
// ---------------------------------------------------------------------------

// The stored `project` field IS the taxonomy bucket. Card-code enum-widen (Boss
// TG4599) then TAXO-UPDATE (Boss 2026-11-28, card 81c044dc, TG10971+TG10973): 27
// canonical prefixes. Net-27 swap -- retired DUB (Dubler channel) + DL (video
// pipeline) are removed and fold to CONT via PROJECT_VALUE_REMAP while keeping
// their historical PREFIX-NNN code (PA -> ASST is the earlier precedent); and two
// new domains are added as their own prefixes: APP (phone + desktop apps) and
// SPEC (spec writing). APP/SPEC are NOT content -- they get their own board lanes,
// so they are deliberately absent from the dashboard CONT_FAMILY. The remaining
// CONT-family (DISC/BIGI) ARE valid standalone project values; on the board they
// still render under the single CONT lane (a frontend display fold, see
// dashboard-new lib/project.ts), but as stored values they are first-class.
// Adding a prefix is a one-line change here (Boss forward rule: a genuinely new
// domain gets its own prefix, same mechanism). The routing key stays the hex id
// -- this only constrains the label bucket.
export const CARD_PROJECTS = [
  'DASH', 'CORE', 'MEM', 'OPS', 'ENG', 'AGENT', 'KANB', 'FIX', 'WEB', 'OAUTH', 'SEC',
  'APP', 'SPEC',
  'CONT', 'DISC', 'BIGI', 'FABLE', 'KHOOT', 'VOICE', 'CV',
  'ASST', 'EDU', 'WELL', 'DEC', 'RES', 'DND', 'BUCC',
] as const

export type CardProject = (typeof CARD_PROJECTS)[number]

export const VALID_PROJECTS: ReadonlySet<string> = new Set(CARD_PROJECTS)

/**
 * Normalize + validate a supplied project value for storage.
 *   - null/undefined -> null (absence is allowed at this layer; the route
 *     enforces presence on create). This grace protects internal system-card
 *     callers and partial PUT updates from throwing.
 *   - a supplied value is trimmed + upper-cased ('dash'/'Dash' -> 'DASH') then
 *     checked against the enum; anything out of enum (incl. empty string or a
 *     multi-token value like 'DASH,ENG') throws InvalidProjectError.
 */
export function normalizeProject(project: string | null | undefined): string | null {
  if (project == null) return null
  const norm = String(project).trim().toUpperCase()
  if (!VALID_PROJECTS.has(norm)) throw new InvalidProjectError(project)
  return norm
}

/**
 * Route policy for POST /api/kanban: a project is MANDATORY on create. Returns
 * the normalized canonical value, or throws InvalidProjectError when the value
 * is absent, blank, or non-canonical (the route maps that to HTTP 400).
 */
export function assertProjectPresent(project: string | null | undefined): string {
  if (project == null || String(project).trim() === '') throw new InvalidProjectError(project)
  return normalizeProject(project)!
}

// Prefix used for the derived display label when a card has no project (card
// d24f63f0). It is NOT a canonical taxonomy value -- just a human-legible
// bucket name for the uncategorized case, mirroring the dashboard "Egyéb" lane.
export const UNSORTED_LABEL_PREFIX = 'UNSORTED'

/**
 * Derive the human-legible display label `<PROJECT>-<id>` for a card (card
 * d24f63f0, Boss TG7471). Example: project=DASH, id=8c823cdc -> `DASH-8c823cdc`.
 *
 * This is a DISPLAY-ONLY derivation, NOT a stored column: it is computed from the
 * already-persisted `project` + `id`, so every existing card gets it for free and
 * nothing truncates the id (no char-limit). It is DISTINCT from `code`
 * (PREFIX-NNN sequence): the label embeds the raw hex id, so a card can always be
 * cited unambiguously even before/without a code.
 *
 * Fallback: a null/undefined/blank project yields `UNSORTED-<id>` -- the same
 * uncategorized convention the dashboard already uses for the "Egyéb" lane. The
 * project is upper-cased so the prefix is canonical regardless of stored casing.
 */
export function deriveCardLabel(project: string | null | undefined, id: string): string {
  const prefix = project != null && String(project).trim() !== ''
    ? String(project).trim().toUpperCase()
    : UNSORTED_LABEL_PREFIX
  return `${prefix}-${id}`
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface KanbanCard {
  id: string
  title: string
  description: string | null
  status: string
  assignee: string | null
  priority: string
  project: string | null
  parent_id: string | null
  due_date: number | null
  sort_order: number
  created_at: number
  updated_at: number
  archived_at: number | null
  dispatched_at: number | null
  /** 1-10 fine-grained attention rank (1 = top). NULL = parked (icebox lane). */
  priority_score: number | null
  /**
   * Card id this card depends on (its blocker), or null. Read-only slice
   * (card ac37d123): the edge is persisted and validated but does NOT yet
   * drive dispatch/unblock behaviour -- that is the separate later slice.
   */
  depends_on: string | null
  /**
   * Human-facing taxonomy code `PREFIX-NNN` (e.g. `ENG-042`), assigned once at
   * create from the card's canonical project prefix and IMMUTABLE thereafter --
   * a later project change never re-sequences it (card cf0d1bfe S2). NULL when
   * the card has no project.
   */
  code: string | null
  /**
   * Epoch-seconds of last meaningful movement: status/assignee change, archive,
   * unarchive, or dispatch. NULL = unmeasured (card predates the column or has
   * not moved since it was added). NEVER written by sort_order-only updates or
   * bulk migrations (card 4326682b).
   */
  last_moved: number | null
  /**
   * Epoch-seconds until which this card is intentionally parked (card fc574fb3).
   * While `parked_until > now` the card is NOT considered stale -- the owner is
   * waiting for an external trigger and cannot act. NULL = no park set.
   */
  parked_until: number | null
  /**
   * Non-zero when the card is blocked on a Boss decision (card fc574fb3).
   * While set the card is NOT considered stale -- it is legitimately waiting for
   * Boss input, not neglected. 0 = not waiting.
   */
  boss_waiting: number
  /**
   * Intake risk-triage (card c81ce4bf). All ADVISORY and nullable -- NULL means
   * not triaged (legacy cards + any card created before this landed). NEVER read
   * by the gate enforcement path. verdict: accept|rescope|needs-info|reject;
   * level: low|medium|high (predicted from card text, same RiskLevel vocabulary
   * as the gate); track: lean|standard|rigorous; tags/reasons are JSON arrays.
   */
  triage_verdict: string | null
  triage_level: string | null
  triage_track: string | null
  triage_tags: string | null
  triage_reasons: string | null
  triaged_at: number | null
  triaged_by: string | null
}

export interface BoardColumn {
  id: string
  label: string
  sort_order: number
  is_terminal: number
  created_at: number
  updated_at: number
}

export interface KanbanComment {
  id: number
  card_id: string
  author: string
  content: string
  created_at: number
}

export interface CreateCardParams {
  id?: string
  title: string
  description?: string | null
  status?: string
  assignee?: string | null
  priority?: string
  priority_score?: number | null
  project?: string | null
  parent_id?: string | null
  depends_on?: string | null
  due_date?: number | null
  sort_order?: number
  suppressIntake?: boolean
  parked_until?: number | null
  boss_waiting?: number
}

export interface UpdateCardParams {
  title?: string
  description?: string | null
  status?: string
  assignee?: string | null
  priority?: string
  priority_score?: number | null
  project?: string | null
  parent_id?: string | null
  depends_on?: string | null
  due_date?: number | null
  sort_order?: number
  suppressIntake?: boolean
  parked_until?: number | null
  boss_waiting?: number
}

// ---------------------------------------------------------------------------
// State machine
// ---------------------------------------------------------------------------

const BUILTIN_STATUSES = new Set(['planned', 'in_progress', 'waiting', 'done', 'icebox'])

// 'icebox' is the parked lane (renamed from legacy 'someday', card 65afc67e). It is
// reachable from any active column (park) and revives back to planned/in_progress.
const ALLOWED_TRANSITIONS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['planned',     new Set(['in_progress', 'waiting', 'icebox', 'done'])],
  ['in_progress', new Set(['waiting', 'done', 'planned', 'icebox'])],
  ['waiting',     new Set(['in_progress', 'planned', 'done', 'icebox'])],
  ['icebox',      new Set(['planned', 'in_progress'])],
  ['done',        new Set(['planned'])],
])

// Retention window for the done-card auto-archive sweep (card 48a92d27). A done
// card older than this is moved out of the active board so it stops bloating the
// /api/kanban payload (the full-board JSON is serialized on the event loop; a
// 1.5MB body under WAL contention blocked the loop ~10s and crash-looped the
// dashboard). 30d keeps recent board history visible while retiring the long tail.
// Reversible (unarchiveCard) and contract-safe (listCards already filters archived).
const DONE_ARCHIVE_DAYS = Number(process.env.DONE_ARCHIVE_DAYS ?? '30')

const BUILTIN_COLUMNS = new Set(['planned', 'in_progress', 'waiting', 'done', 'icebox'])

// ---------------------------------------------------------------------------
// Priority score (1-10 fine-grained attention rank, card 65afc67e)
// ---------------------------------------------------------------------------

// The parked lane carries no score (excluded from drain/heartbeat ordering).
const PARKED_STATUS = 'icebox'

// Default score for a new/active card when no explicit 1-10 is given: the centre
// of its priority bucket. Mirrors the live-data backfill so create and migrate agree.
function bucketCenterScore(priority: string | null | undefined): number {
  switch (priority) {
    case 'urgent': return 2
    case 'high':   return 4
    case 'low':    return 9
    case 'normal':
    default:       return 6
  }
}

// Throws InvalidPriorityScoreError unless v is an integer in [1,10]. NULL/undefined
// are caller-validated separately (NULL is only legal for the parked lane).
function assertValidPriorityScore(v: unknown): void {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 10) {
    throw new InvalidPriorityScoreError(v)
  }
}

// Resolve the score to persist for a card given its status + requested values.
// Parked (icebox) cards always store NULL; active cards take the explicit score
// (validated) or fall back to the bucket centre of their priority.
function resolvePriorityScore(status: string, priority: string | null | undefined, explicit: number | null | undefined): number | null {
  if (status === PARKED_STATUS) return null
  if (explicit === null || explicit === undefined) return bucketCenterScore(priority)
  assertValidPriorityScore(explicit)
  return explicit
}

// Recompute a card's score on update. An explicit value always wins (validated).
// Otherwise: parking clears the score; reviving from the parked lane or a legacy
// NULL gets a bucket centre; a priority-bucket change re-centres; else unchanged.
function computeUpdatedScore(
  card: KanbanCard,
  params: UpdateCardParams,
  newStatus: string,
  newPriority: string,
): number | null {
  if (params.priority_score !== undefined) return resolvePriorityScore(newStatus, newPriority, params.priority_score)
  if (newStatus === PARKED_STATUS) return null
  if (card.priority_score === null) return bucketCenterScore(newPriority)
  if (params.priority !== undefined && params.priority !== card.priority) return bucketCenterScore(newPriority)
  return card.priority_score
}

// Per-level stale threshold in seconds (card 65afc67e rubric §4): how long a card
// may sit untouched before it is a red flag. Parked cards never go stale.
const STALE_THRESHOLD_SECONDS: Record<number, number> = {
  1: 2 * 3600,        // SEV1: 2h
  2: 12 * 3600,       // urgent: half a day
  3: 24 * 3600, 4: 24 * 3600,                 // high: 1 day
  5: 3 * 86400, 6: 3 * 86400, 7: 3 * 86400,   // normal: 3 days
  8: 7 * 86400, 9: 7 * 86400, 10: 7 * 86400,  // low: 7 days
}

export function staleThresholdSeconds(score: number | null): number | null {
  if (score === null || score === undefined) return null
  return STALE_THRESHOLD_SECONDS[score] ?? null
}

/**
 * Returns true/false/`'unknown'`.
 * Precedence (card 4326682b):
 *   1. last_moved NOT NULL  -> use last_moved for age comparison
 *   2. last_moved NULL, updated_at NOT in bulk-stamp burst window -> updated_at as proxy
 *   3. last_moved NULL, updated_at IN burst window -> 'unknown' (unmeasured; NEVER false)
 *
 * depends_on (card 19bb3852): if the card points to a non-done, non-archived blocker
 * the card is legitimately blocked and is NOT considered stale. Pass `lookupBlocker`
 * to enable this check; without it the depends_on field is ignored (backward compat).
 *
 * parked_until / boss_waiting (card fc574fb3): a card is NOT stale while its
 * owner legitimately cannot act -- parked until a future epoch, or blocked on a
 * Boss decision. Both checks come before the age test so they cannot produce a
 * false-stale signal.
 */
export function isCardStale(
  card: Pick<KanbanCard, 'priority_score' | 'updated_at' | 'last_moved' | 'status'> & {
    depends_on?: string | null
    parked_until?: number | null
    boss_waiting?: number
  },
  nowSec: number = Math.floor(Date.now() / 1000),
  lookupBlocker?: (id: string) => { status: string; archived_at?: number | null } | null | undefined,
): boolean | 'unknown' {
  if (card.status === PARKED_STATUS || card.status === 'done') return false
  const threshold = staleThresholdSeconds(card.priority_score)
  if (threshold === null) return false

  if (card.depends_on && lookupBlocker) {
    const blocker = lookupBlocker(card.depends_on)
    if (blocker && blocker.status !== 'done' && !blocker.archived_at) {
      return false
    }
  }
  if (card.parked_until != null && card.parked_until > nowSec) return false
  if (card.boss_waiting) return false

  if (card.last_moved !== null && card.last_moved !== undefined) {
    return nowSec - card.last_moved >= threshold
  }

  const ts = card.updated_at
  if (ts >= BULK_STAMP_BURST_START && ts <= BULK_STAMP_BURST_END) {
    return 'unknown'
  }

  return nowSec - ts >= threshold
}

// ---------------------------------------------------------------------------
// Schema migration (additive, idempotent -- mirrors noa-scheduler applyBBlockColumns)
// ---------------------------------------------------------------------------

const KANBAN_MIGRATIONS = [
  `ALTER TABLE kanban_cards ADD COLUMN priority_score INTEGER`,
  `ALTER TABLE kanban_cards ADD COLUMN depends_on TEXT REFERENCES kanban_cards(id)`,
  `ALTER TABLE kanban_cards ADD COLUMN code TEXT`,
  `ALTER TABLE kanban_cards ADD COLUMN last_moved INTEGER`,
  `ALTER TABLE kanban_cards ADD COLUMN parked_until INTEGER`,
  `ALTER TABLE kanban_cards ADD COLUMN boss_waiting INTEGER NOT NULL DEFAULT 0`,
  // Intake risk-triage (card c81ce4bf). All nullable + advisory: a card with
  // every triage_* NULL behaves exactly as before (back-compat). NEVER read by
  // the gate enforcement path (src/web/gate-check.ts).
  `ALTER TABLE kanban_cards ADD COLUMN triage_verdict TEXT`,
  `ALTER TABLE kanban_cards ADD COLUMN triage_level TEXT`,
  `ALTER TABLE kanban_cards ADD COLUMN triage_track TEXT`,
  `ALTER TABLE kanban_cards ADD COLUMN triage_tags TEXT`,
  `ALTER TABLE kanban_cards ADD COLUMN triage_reasons TEXT`,
  `ALTER TABLE kanban_cards ADD COLUMN triaged_at INTEGER`,
  `ALTER TABLE kanban_cards ADD COLUMN triaged_by TEXT`,
]

// The 07-29 taxonomy-backfill burst rewrote updated_at on 253 cards within
// this 41-second window [1785334212..1785334253]. A card whose last_moved is
// NULL and whose updated_at falls inside this window is UNMEASURED (the column
// value reflects when the migration ran, not when the card last moved).
// isCardStale returns 'unknown' for such cards -- never collapses to false.
// Card 4326682b.
export const BULK_STAMP_BURST_START = 1785334212
export const BULK_STAMP_BURST_END   = 1785334253

// SQL predicate for non-archived cards. Includes the `= 0` guard for legacy
// rows stamped before NULL became the canonical non-archived value.
export const NOT_ARCHIVED_SQL = 'archived_at IS NULL OR archived_at = 0'

// ---------------------------------------------------------------------------
// Card-code auto-sequence (card cf0d1bfe S2)
// ---------------------------------------------------------------------------

/** Render a per-prefix sequence number as the canonical `PREFIX-NNN` code. */
export function formatCode(prefix: string, seq: number): string {
  return `${prefix}-${String(seq).padStart(3, '0')}`
}

/**
 * Allocate the next code for a canonical prefix and return it, bumping the
 * per-prefix counter. The counter (kanban_code_seq) is monotonic: it only ever
 * increases, so a deleted card's number is never reused (the gap stays). This is
 * why the sequence is NOT derived from MAX(code): a MAX would rewind when the
 * highest card is deleted. better-sqlite3 runs synchronously in-process, so the
 * read-then-upsert pair is effectively atomic (single writer).
 */
function allocateCode(db: ReturnType<typeof getNoaDb>, prefix: string): string {
  const row = db.prepare('SELECT last_seq FROM kanban_code_seq WHERE prefix = ?').get(prefix) as
    | { last_seq: number }
    | undefined
  const next = (row?.last_seq ?? 0) + 1
  db.prepare(
    `INSERT INTO kanban_code_seq (prefix, last_seq) VALUES (?, ?)
       ON CONFLICT(prefix) DO UPDATE SET last_seq = excluded.last_seq`,
  ).run(prefix, next)
  return formatCode(prefix, next)
}

export function applyKanbanMigrations(db = getNoaDb()): void {
  for (const stmt of KANBAN_MIGRATIONS) {
    try { db.exec(stmt) } catch { /* column already exists -- ok */ }
  }
  // Migrate any legacy 'someday' cards into the canonical 'icebox' parked lane
  // (runs independently so it is never skipped by a column-reconcile failure).
  try {
    db.exec(`UPDATE kanban_cards SET status = 'icebox' WHERE status = 'someday'`)
  } catch { /* table absent in a partial schema -- ok */ }
  // Reconcile the board_columns lane: rename someday->icebox when icebox does not
  // yet exist (live noa.db); if both exist (a fresh schema already seeds icebox),
  // drop the orphan someday column so there is exactly ONE parking lane.
  try {
    const hasSomeday = db.prepare("SELECT 1 FROM board_columns WHERE id = 'someday'").get()
    const hasIcebox = db.prepare("SELECT 1 FROM board_columns WHERE id = 'icebox'").get()
    if (hasSomeday && !hasIcebox) {
      db.exec(`UPDATE board_columns SET id = 'icebox', label = 'Jegelve' WHERE id = 'someday'`)
    } else if (hasSomeday && hasIcebox) {
      db.exec(`DELETE FROM board_columns WHERE id = 'someday'`)
    }
    invalidateColumnsCache()
  } catch { /* board_columns absent in a partial schema -- ok */ }
  // Backfill bucket-centre scores for active cards that predate the column.
  // Parked (icebox) cards stay NULL by design (excluded from ordering).
  // `status IS NOT 'icebox'` (not `!=`) so the lane test is NULL-safe: in SQLite
  // `NULL != 'icebox'` is NULL (unknown) and would silently skip a NULL-status
  // card, leaving it scoreless and unorderable; `NULL IS NOT 'icebox'` is TRUE,
  // so a non-parked (incl. malformed NULL-status) card gets a score. Mirrors the
  // buildCfdSnapshot fix in PR#709 (card aad1dc7e).
  try {
    db.exec(`UPDATE kanban_cards SET priority_score = CASE priority
        WHEN 'urgent' THEN 2 WHEN 'high' THEN 4 WHEN 'low' THEN 9 ELSE 6 END
      WHERE priority_score IS NULL AND status IS NOT 'icebox' AND archived_at IS NULL`)
  } catch { /* ok */ }
  // Fold pre-enforcement drifted project VALUES into the canonical taxonomy
  // (card cf0d1bfe S1). #439 closed the write-path gate, but rows created before
  // it can still carry a non-canonical value; on the live board 'test-metrics'
  // (test-tooling cards) drifted in. This is VALUE-based, never card-id based --
  // ephemeral ids do not belong in permanent migration code. Mirrors the
  // someday->icebox canonical rename above; idempotent. Every target is a
  // canonical prefix (CardProject), so a rule can never point outside the enum.
  for (const [from, to] of Object.entries(PROJECT_VALUE_REMAP)) {
    try {
      db.prepare(`UPDATE kanban_cards SET project = ? WHERE project = ?`).run(to, from)
    } catch { /* table absent in a partial schema -- ok */ }
  }
  // MEM-008: normalize rows where updated_at or last_moved was written as epoch-ms
  // (13-digit value > 1e12) instead of epoch-sec (10-digit). The corrupted row
  // aa67106f / id=570030c9 was caused by a write-path that called Date.now() without
  // Math.floor(.../ 1000). Integer-divide by 1000 brings them back to epoch-sec.
  // Idempotent: a row already in epoch-sec (< 1e12) is never touched.
  try {
    db.exec(`UPDATE kanban_cards SET updated_at = updated_at / 1000 WHERE updated_at > 1000000000000`)
    db.exec(`UPDATE kanban_cards SET last_moved = last_moved / 1000 WHERE last_moved > 1000000000000`)
  } catch { /* table or column absent in a partial schema -- ok */ }
  // Card-code backfill (card cf0d1bfe S2). Runs AFTER the project value-remap so a
  // folded value (test-metrics -> ENG) is coded under its canonical prefix. Assign
  // a `PREFIX-NNN` code to every code-less card that carries a CANONICAL project,
  // in created_at ASC order per prefix (tie-break rowid for determinism), and leave
  // the counter positioned to continue after the highest number assigned. Cards
  // with an unset or non-canonical project get no code (they are not groupable).
  // Idempotent: a second run finds no code-less carded rows and does nothing.
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS kanban_code_seq (prefix TEXT PRIMARY KEY, last_seq INTEGER NOT NULL)`)
    const prefixes = db
      .prepare(`SELECT DISTINCT project AS p FROM kanban_cards WHERE project IS NOT NULL AND code IS NULL`)
      .all() as Array<{ p: string }>
    const pickRows = db.prepare(
      `SELECT id FROM kanban_cards WHERE project = ? AND code IS NULL ORDER BY created_at ASC, rowid ASC`,
    )
    const setCode = db.prepare(`UPDATE kanban_cards SET code = ? WHERE id = ?`)
    const bumpSeq = db.prepare(
      `INSERT INTO kanban_code_seq (prefix, last_seq) VALUES (?, ?)
         ON CONFLICT(prefix) DO UPDATE SET last_seq = excluded.last_seq`,
    )
    for (const { p } of prefixes) {
      if (!VALID_PROJECTS.has(p)) continue // only canonical prefixes get codes
      const seqRow = db.prepare('SELECT last_seq FROM kanban_code_seq WHERE prefix = ?').get(p) as
        | { last_seq: number }
        | undefined
      let n = seqRow?.last_seq ?? 0
      const rows = pickRows.all(p) as Array<{ id: string }>
      for (const { id } of rows) {
        n += 1
        setCode.run(formatCode(p, n), id)
      }
      if (rows.length > 0) bumpSeq.run(p, n)
    }
  } catch { /* table absent in a partial schema -- ok */ }
}

// Legacy/drifted project value -> canonical prefix. Only values that appeared on
// the board before enum enforcement need an entry; an UNSET project is left for a
// one-off operational cleanup (it needs a human category call), and an unknown
// value is deliberately left as-is so it stays visible as drift.
export const PROJECT_VALUE_REMAP: Readonly<Record<string, CardProject>> = {
  'test-metrics': 'ENG',
  // enum-widen (Boss TG4599): PA retired -> ASST. Value-based fold, so live
  // PA cards move buckets while their code-backfill runs AFTER this remap and
  // only touches code-less rows -- an existing PA-NNN code stays immutable
  // (identical to any other reproject; the code is a permanent historical id).
  PA: 'ASST',
  // TAXO-TRIM (Boss 2026-11-28, card 81c044dc): Dubler channel (DUB) + video
  // pipeline (DL) retired. The ~18 DUB + ~9 DL historical cards fold to CONT on
  // the next migration pass; their immutable DUB-NNN / DL-NNN codes stay as
  // permanent historical ids (the code-backfill only touches code-less rows).
  DUB: 'CONT',
  DL: 'CONT',
}

// ---------------------------------------------------------------------------
// Dispatch config (injectable for tests)
// ---------------------------------------------------------------------------

let _isRunning: (name: string) => boolean = () => false
let _agentNamesOverride: string[] | null = null

export function configureKanban(opts: { isRunning?: (name: string) => boolean; agentNames?: string[] }): void {
  if (opts.isRunning !== undefined) _isRunning = opts.isRunning
  if (opts.agentNames !== undefined) _agentNamesOverride = opts.agentNames
}

// ---------------------------------------------------------------------------
// Column cache (refreshed on board_columns change)
// ---------------------------------------------------------------------------

let _validStatusIds: Set<string> | null = null

function getValidStatusIds(): Set<string> {
  if (!_validStatusIds) {
    const rows = getNoaDb().prepare('SELECT id FROM board_columns').all() as { id: string }[]
    _validStatusIds = new Set(rows.map((r) => r.id))
  }
  return _validStatusIds
}

export function invalidateColumnsCache(): void {
  _validStatusIds = null
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

function assertValidTransition(fromStatus: string, toStatus: string): void {
  // Validate against board_columns cache -- 'archived' is not a column so it fails here (AC-1, AC-2a)
  const validIds = getValidStatusIds()
  if (!validIds.has(toStatus)) throw new InvalidStatusError(toStatus)
  // Same-status is a valid no-op move (spec section 5 edge case)
  if (fromStatus === toStatus) return

  // For builtin source statuses: check the explicit allowed-targets list.
  // If toStatus is also a builtin and not in the allowed set -> forbidden.
  // If toStatus is a custom column (not a builtin) -> open-to-open; allowed.
  const allowed = ALLOWED_TRANSITIONS.get(fromStatus)
  if (allowed !== undefined && !allowed.has(toStatus) && BUILTIN_STATUSES.has(toStatus)) {
    throw new InvalidTransitionError(fromStatus, toStatus)
  }
  // Custom source statuses: no explicit transition table; only the builtin checks above apply.
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function getCard(id: string): KanbanCard | undefined {
  return getNoaDb().prepare('SELECT * FROM kanban_cards WHERE id = ?').get(id) as KanbanCard | undefined
}

function maxSortOrderInStatus(status: string): number {
  const row = getNoaDb().prepare(
    'SELECT MAX(sort_order) as m FROM kanban_cards WHERE status = ? AND archived_at IS NULL'
  ).get(status) as { m: number | null }
  return row?.m ?? 0
}

// Exported + db-injectable for testability: the NULL-status boundary below is
// unreachable through the public API (status is NOT NULL), so the regression
// guard drives this directly with a minimal nullable schema (card 32fd645b).
export function checkAllChildrenDone(parentId: string, db: Database.Database = getNoaDb()): void {
  const total = (db.prepare('SELECT COUNT(*) as n FROM kanban_cards WHERE parent_id = ?').get(parentId) as { n: number }).n
  if (total === 0) return
  // `status IS NOT 'done'` (not `!=`) so the active-child test is NULL-safe:
  // in SQLite `NULL != 'done'` is NULL (unknown) and would drop a NULL-status
  // child from the active count, so a parent with one malformed (not-done) child
  // and the rest done would FALSELY emit children_all_done. `NULL IS NOT 'done'`
  // is TRUE, so a NULL-status child counts as active and blocks the false signal
  // (fail-closed). Same NULL-safety class as PR#709 / PR#710 (card 32fd645b).
  const active = (db.prepare(
    "SELECT COUNT(*) as n FROM kanban_cards WHERE parent_id = ? AND status IS NOT 'done' AND archived_at IS NULL"
  ).get(parentId) as { n: number }).n
  if (active === 0) {
    emitOrDefer({ type: 'kanban', id: parentId, action: 'children_all_done' })
  }
}

function maybeEmitIntake(card: KanbanCard, triage?: IntakeResult): void {
  if (card.status === PARKED_STATUS) return
  if (card.assignee) {
    const knownAgents = new Set([MAIN_AGENT_ID, ...(_agentNamesOverride ?? listAgentNames())])
    if (knownAgents.has(card.assignee)) return
  }
  emitOrDefer({
    type: 'kanban',
    id: card.id,
    action: 'intake',
    card: {
      id: card.id,
      title: card.title,
      description: card.description ?? null,
      assignee: card.assignee ?? null,
      priority: card.priority,
      status: card.status,
    },
    ...(triage ? { triage: { verdict: triage.verdict, level: triage.level, track: triage.track, tags: triage.tags, reasons: triage.reasons } } : {}),
  })
}

function dispatchCard(card: KanbanCard): void {
  try {
    // AC-3a: skip if already dispatched (re-check inside try for fire-and-forget isolation)
    const current = getNoaDb().prepare('SELECT dispatched_at FROM kanban_cards WHERE id = ?').get(card.id) as { dispatched_at: number | null } | undefined
    if (!current || current.dispatched_at !== null) return

    const target = resolveKanbanDispatchTarget(card.assignee, {
      ownerName: OWNER_NAME,
      botName: BOT_NAME,
      mainAgentId: MAIN_AGENT_ID,
      agentNames: _agentNamesOverride ?? listAgentNames(),
      isRunning: _isRunning,
    })
    if (!target) return

    // T1 race guard: UPDATE WHERE dispatched_at IS NULL ensures only one winner
    const raceResult = getNoaDb().prepare(
      'UPDATE kanban_cards SET dispatched_at = unixepoch() WHERE id = ? AND dispatched_at IS NULL'
    ).run(card.id)
    if (raceResult.changes === 0) return

    const content = `[Kanban #${card.id}] ${card.title} -- kartyad in_progress-re kerult. Ha kesz vagy, huzd done-ra.`
    const now = Math.floor(Date.now() / 1000)
    getNoaDb().prepare(
      'INSERT INTO agent_messages (from_agent, to_agent, content, status, created_at, ack_expected, priority, in_reply_to) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(MAIN_AGENT_ID, target, content, 'pending', now, 0, 50, null)

    emitOrDefer({ type: 'message', id: String(now), action: 'created' })
  } catch (err) {
    logger.warn({ err, cardId: card.id }, 'Kanban dispatch failed (fire-and-forget)')
  }
}

// ---------------------------------------------------------------------------
// Card CRUD
// ---------------------------------------------------------------------------

// Validate a depends_on edge (card ac37d123). null clears it (always allowed).
// A non-null blocker must exist, not be archived, and not be the card itself.
// selfId is the id of the card carrying the edge (known on update, generated on
// create) so a self-dependency is rejected before it can be stored.
function validateDependsOn(db: ReturnType<typeof getNoaDb>, dependsOn: string, selfId: string): void {
  if (dependsOn === selfId) throw new SelfDependencyError(selfId)
  const blocker = db.prepare('SELECT id, archived_at FROM kanban_cards WHERE id = ?').get(dependsOn) as { id: string; archived_at: number | null } | undefined
  if (!blocker || blocker.archived_at !== null) throw new DependencyNotFoundError(dependsOn)
}

export function createCard(params: CreateCardParams): KanbanCard {
  const db = getNoaDb()
  const now = Math.floor(Date.now() / 1000)
  const status = params.status ?? 'planned'
  const id = params.id ?? randomUUID().slice(0, 8)

  // Validate status via board_columns cache (AC-1; 'archived' is not a column and fails here)
  const validIds = getValidStatusIds()
  if (!validIds.has(status)) throw new InvalidStatusError(status)

  // Validate + normalize the project taxonomy value (card cf0d1bfe). Absence is
  // allowed here (grace for internal callers); a supplied non-canonical value throws.
  const project = normalizeProject(params.project)

  // Check parent exists and is not archived
  if (params.parent_id) {
    const parent = db.prepare('SELECT id, archived_at FROM kanban_cards WHERE id = ?').get(params.parent_id) as { id: string; archived_at: number | null } | undefined
    if (!parent || parent.archived_at !== null) throw new ParentNotFoundError(params.parent_id)
  }

  // Check the dependency edge before insert (self-ref uses the id we are about to assign)
  if (params.depends_on != null) validateDependsOn(db, params.depends_on, id)

  // Intake risk-triage (card c81ce4bf): deterministic, advisory, pure. Runs
  // synchronously (cheap text ops + one fingerprint scan of open cards). It NEVER
  // blocks creation -- a REJECT auto-parks the card (icebox) instead of refusing
  // the insert, and fires a distinct notification. Skipped when suppressIntake is
  // set (breakdown-accept / assigned-to-known-agent), exactly as the bare intake
  // event is today. The deterministic core is always on (cheap + pure); the
  // advisory LLM enrichment is a separate async, opt-in layer (not in this path).
  let triage: IntakeResult | null = null
  let effectiveStatus = status
  if (!params.suppressIntake) {
    const openRows = db.prepare(
      "SELECT id, title, description FROM kanban_cards WHERE (archived_at IS NULL OR archived_at = 0) AND status != 'done'"
    ).all() as Array<{ id: string; title: string; description: string | null }>
    const openCards = openRows
      .filter((c) => c.id !== id)
      .map((c) => ({ id: c.id, fingerprint: contentFingerprint(c.title, c.description) }))
    triage = classifyCardIntake({ title: params.title, description: params.description ?? null }, openCards)
    // REJECT -> auto-park (non-blocking). Only override an otherwise-active
    // status; an explicit icebox/park the caller already chose is respected.
    if (triage.verdict === 'reject' && effectiveStatus !== PARKED_STATUS) {
      effectiveStatus = PARKED_STATUS
    }
  }

  const sortOrder = params.sort_order !== undefined ? params.sort_order : maxSortOrderInStatus(effectiveStatus) + 1.0
  const priority = params.priority ?? 'normal'
  const priorityScore = resolvePriorityScore(effectiveStatus, priority, params.priority_score)

  // Assign the immutable taxonomy code from the project prefix (card cf0d1bfe S2).
  // Allocated last, after every validation has passed, so a rejected create does
  // not burn a sequence number. Absent project -> no code.
  const code = project != null ? allocateCode(db, project) : null

  db.prepare(
    `INSERT INTO kanban_cards (id, title, description, status, assignee, priority, project, parent_id, due_date, sort_order, created_at, updated_at, priority_score, depends_on, code, parked_until, boss_waiting, triage_verdict, triage_level, triage_track, triage_tags, triage_reasons, triaged_at, triaged_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id, params.title, params.description ?? null, effectiveStatus,
    params.assignee ?? null, priority,
    project, params.parent_id ?? null, params.due_date ?? null,
    sortOrder, now, now, priorityScore, params.depends_on ?? null, code,
    params.parked_until ?? null, params.boss_waiting ?? 0,
    triage ? triage.verdict : null,
    triage ? triage.level : null,
    triage ? triage.track : null,
    triage ? JSON.stringify(triage.tags) : null,
    triage ? JSON.stringify(triage.reasons) : null,
    triage ? now : null,
    triage ? 'intake-core' : null,
  )

  emitOrDefer({ type: 'kanban', id, action: 'created' })

  const card = getCard(id)!

  if (triage && triage.verdict === 'reject') {
    // Distinct, non-silent "triage-rejected, review this" signal (marveen Q3).
    // The card lands in the icebox lane it SHARES with policy-parked cards, so
    // the queryable distinguisher is triage_verdict='reject', NOT the status.
    // Deliberately a separate action from the policy-park sweep.
    emitOrDefer({
      type: 'kanban',
      id,
      action: 'triage_rejected',
      card: {
        id: card.id,
        title: card.title,
        description: card.description ?? null,
        assignee: card.assignee ?? null,
        priority: card.priority,
        status: card.status,
      },
      triage: { verdict: triage.verdict, level: triage.level, track: triage.track, tags: triage.tags, reasons: triage.reasons },
    })
  } else if (!params.suppressIntake) {
    maybeEmitIntake(card, triage ?? undefined)
  }

  return card
}

// Patch a card's triage fields (card c81ce4bf). Used by the ADVISORY enrichment
// layer (async, opt-in) to attach an LLM feasibility judgment + rationale. The
// verdict may only move STRICTER (accept < rescope < needs-info < reject) --
// isWeakeningVerdict is enforced HERE in code (chad obligation c-MEDIUM), not by
// prompt discipline, so the advisory layer can never clear a deterministic
// reject. Throws TriageWeakenError on a weakening transition; the route maps it
// to 400. This path does NOT dispatch builds (chad obligation c-LOW): it only
// writes triage_* columns -- see the route caller for the no-build-tool note.
export class TriageWeakenError extends Error {
  constructor(public readonly current: IntakeVerdict, public readonly next: IntakeVerdict) {
    super(`triage verdict may not weaken: ${current} -> ${next}`)
    this.name = 'TriageWeakenError'
  }
}

export interface PatchTriageParams {
  verdict?: IntakeVerdict
  level?: string
  track?: string
  tags?: string[]
  reasons?: string[]
  by: string
}

export function patchTriage(id: string, params: PatchTriageParams): boolean {
  const db = getNoaDb()
  const card = getCard(id)
  if (!card) return false
  const now = Math.floor(Date.now() / 1000)

  if (params.verdict !== undefined) {
    if (!INTAKE_VERDICTS.includes(params.verdict)) {
      throw new TriageWeakenError((card.triage_verdict as IntakeVerdict) ?? 'accept', params.verdict)
    }
    // Monotonicity: never weaken an existing verdict. A fresh (NULL) verdict can
    // take any value; thereafter only equal-or-stricter is accepted.
    const current = card.triage_verdict as IntakeVerdict | null
    if (current !== null && isWeakeningVerdict(current, params.verdict)) {
      throw new TriageWeakenError(current, params.verdict)
    }
  }

  db.prepare(
    `UPDATE kanban_cards SET
       triage_verdict = COALESCE(?, triage_verdict),
       triage_level   = COALESCE(?, triage_level),
       triage_track   = COALESCE(?, triage_track),
       triage_tags    = COALESCE(?, triage_tags),
       triage_reasons = COALESCE(?, triage_reasons),
       triaged_at = ?, triaged_by = ?
     WHERE id = ?`
  ).run(
    params.verdict ?? null,
    params.level ?? null,
    params.track ?? null,
    params.tags ? JSON.stringify(params.tags) : null,
    params.reasons ? JSON.stringify(params.reasons) : null,
    now,
    params.by,
    id,
  )
  emitOrDefer({ type: 'kanban', id, action: 'triage_patched' })
  return true
}

export { getCard }

export function updateCard(id: string, params: UpdateCardParams): boolean {
  const card = getCard(id)
  if (!card) return false

  // Validate status transition if status changes
  if (params.status !== undefined && params.status !== card.status) {
    assertValidTransition(card.status, params.status)
  }

  // Validate the dependency edge if it is being set (null clears it, always allowed)
  if (params.depends_on != null) validateDependsOn(getNoaDb(), params.depends_on, id)

  const now = Math.floor(Date.now() / 1000)
  const prevTitle = card.title
  const prevDescription = card.description

  const newStatus = params.status ?? card.status
  const newPriority = params.priority ?? card.priority
  // Validate-when-supplied (card cf0d1bfe): omitting project keeps the current
  // value (partial-update grace); a supplied value is normalized/validated, and
  // an explicit null clears it (graceful, no throw).
  const newProject = params.project !== undefined ? normalizeProject(params.project) : card.project
  // Code is IMMUTABLE once set (card cf0d1bfe S2): a project change never
  // re-sequences an existing code. The ONLY mutation is a first assignment -- a
  // card that never had a code gains one when it acquires a project.
  const newCode = card.code != null ? card.code : (newProject != null ? allocateCode(getNoaDb(), newProject) : null)

  const f: KanbanCard = {
    ...card,
    title: params.title ?? card.title,
    description: params.description !== undefined ? params.description : card.description,
    status: newStatus,
    assignee: params.assignee !== undefined ? params.assignee : card.assignee,
    priority: newPriority,
    priority_score: computeUpdatedScore(card, params, newStatus, newPriority),
    project: newProject,
    parent_id: params.parent_id !== undefined ? params.parent_id : card.parent_id,
    depends_on: params.depends_on !== undefined ? params.depends_on : card.depends_on,
    due_date: params.due_date !== undefined ? params.due_date : card.due_date,
    sort_order: params.sort_order ?? card.sort_order,
    updated_at: now,
    code: newCode,
    last_moved: card.last_moved,
    parked_until: params.parked_until !== undefined ? params.parked_until : card.parked_until,
    boss_waiting: params.boss_waiting !== undefined ? params.boss_waiting : card.boss_waiting,
  }

  // Set last_moved ONLY when status or assignee actually changes (write != change).
  // Sort, description, title, priority, project, etc. are NOT movement (card 4326682b).
  const statusMoved = f.status !== card.status
  const assigneeMoved = f.assignee !== card.assignee
  const newLastMoved = (statusMoved || assigneeMoved) ? now : card.last_moved

  const changed = getNoaDb().prepare(
    `UPDATE kanban_cards SET title=?, description=?, status=?, assignee=?, priority=?, project=?, parent_id=?, depends_on=?, due_date=?, sort_order=?, updated_at=?, priority_score=?, code=?, last_moved=?, parked_until=?, boss_waiting=?
     WHERE id=?`
  ).run(f.title, f.description, f.status, f.assignee, f.priority, f.project, f.parent_id, f.depends_on, f.due_date, f.sort_order, f.updated_at, f.priority_score, f.code, newLastMoved, f.parked_until, f.boss_waiting, id).changes > 0

  if (!changed) return false

  emitOrDefer({ type: 'kanban', id, action: 'updated' })

  // Dispatch if entered in_progress
  if (f.status === 'in_progress' && card.status !== 'in_progress') {
    dispatchCard({ ...f, id })
  }

  // Check all children done when this card (as a child) moves to done
  if (f.status === 'done' && card.status !== 'done' && card.parent_id) {
    checkAllChildrenDone(card.parent_id)
  }

  // Emit intake if title or description changed
  const titleChanged = f.title !== prevTitle
  const descChanged = f.description !== prevDescription
  if ((titleChanged || descChanged) && !params.suppressIntake) {
    maybeEmitIntake({ ...f, id })
  }

  return true
}

export function moveCard(id: string, toStatus: string, sortOrder: number): boolean {
  if (sortOrder <= 0) throw new InvalidSortOrderError(sortOrder)

  const card = getCard(id)
  if (!card) return false

  // Archived card cannot be moved without unarchiving first (AC-2b)
  if (card.archived_at !== null) {
    throw new InvalidTransitionError(card.status, toStatus)
  }

  assertValidTransition(card.status, toStatus)

  const now = Math.floor(Date.now() / 1000)
  // Crossing the icebox boundary adjusts the score: parking clears it; reviving an
  // unscored card to an active lane gives it a bucket centre. Otherwise unchanged.
  const newScore = computeUpdatedScore(card, { status: toStatus }, toStatus, card.priority)
  const changed = getNoaDb().prepare(
    'UPDATE kanban_cards SET status=?, sort_order=?, updated_at=?, priority_score=?, last_moved=? WHERE id=?'
  ).run(toStatus, sortOrder, now, newScore, now, id).changes > 0

  if (!changed) return false

  emitOrDefer({ type: 'kanban', id, action: 'moved' })

  // Dispatch on entering in_progress (fire-and-forget)
  if (toStatus === 'in_progress') {
    dispatchCard({ ...card, status: toStatus })
  }

  // Check all children done if this card (as a child) moves to done
  if (toStatus === 'done' && card.parent_id) {
    checkAllChildrenDone(card.parent_id)
  }

  return true
}

export function archiveCard(id: string): boolean {
  const card = getCard(id)
  if (!card) return false
  // No-op if already archived (AC-5 edge case)
  if (card.archived_at !== null) return true

  const now = Math.floor(Date.now() / 1000)
  getNoaDb().prepare('UPDATE kanban_cards SET archived_at=?, updated_at=?, last_moved=? WHERE id=?').run(now, now, now, id)
  emitOrDefer({ type: 'kanban', id, action: 'archived' })

  // Check all children done (archiving a child counts as removing it from active)
  if (card.parent_id) checkAllChildrenDone(card.parent_id)

  return true
}

export function unarchiveCard(id: string): boolean {
  const card = getCard(id)
  if (!card) return false

  // Place at end of current status column
  const newSortOrder = maxSortOrderInStatus(card.status) + 1.0
  const now = Math.floor(Date.now() / 1000)
  const changed = getNoaDb().prepare(
    'UPDATE kanban_cards SET archived_at=NULL, sort_order=?, updated_at=?, last_moved=? WHERE id=?'
  ).run(newSortOrder, now, now, id).changes > 0

  if (changed) emitOrDefer({ type: 'kanban', id, action: 'unarchived' })
  return changed
}

export function deleteCard(id: string): boolean {
  const card = getCard(id)
  if (!card) return false

  const db = getNoaDb()
  const allChildren = db.prepare(
    'SELECT id, status, archived_at FROM kanban_cards WHERE parent_id = ?'
  ).all(id) as Array<{ id: string; status: string; archived_at: number | null }>

  const hasActive = allChildren.some((c) => c.status !== 'done' && c.archived_at === null)
  if (hasActive) throw new HasActiveChildrenError(id)

  // Delete children first (application-layer cascade)
  for (const child of allChildren) {
    db.prepare('DELETE FROM kanban_comments WHERE card_id = ?').run(child.id)
    db.prepare('DELETE FROM kanban_cards WHERE id = ?').run(child.id)
  }

  db.prepare('DELETE FROM kanban_comments WHERE card_id = ?').run(id)
  db.prepare('DELETE FROM kanban_cards WHERE id = ?').run(id)
  emitOrDefer({ type: 'kanban', id, action: 'deleted' })
  return true
}

export function listCards(filter?: { status?: string }): KanbanCard[] {
  const db = getNoaDb()
  if (filter?.status) {
    return db.prepare(
      'SELECT * FROM kanban_cards WHERE status=? AND archived_at IS NULL ORDER BY sort_order ASC'
    ).all(filter.status) as KanbanCard[]
  }
  return db.prepare(
    'SELECT * FROM kanban_cards WHERE archived_at IS NULL ORDER BY status, sort_order ASC'
  ).all() as KanbanCard[]
}

export function listArchived(): KanbanCard[] {
  return getNoaDb().prepare(
    'SELECT * FROM kanban_cards WHERE archived_at IS NOT NULL ORDER BY archived_at DESC'
  ).all() as KanbanCard[]
}

export function getChildCards(parentId: string): KanbanCard[] {
  return getNoaDb().prepare(
    'SELECT * FROM kanban_cards WHERE parent_id=? AND archived_at IS NULL ORDER BY sort_order ASC'
  ).all(parentId) as KanbanCard[]
}

export function reorderCards(updates: Array<{ id: string; sort_order: number }>): void {
  if (updates.length === 0) return
  const db = getNoaDb()

  // Verify all cards belong to the same status column
  const statuses = updates.map((u) => {
    const row = db.prepare('SELECT status FROM kanban_cards WHERE id=?').get(u.id) as { status: string } | undefined
    return row?.status
  })
  const unique = new Set(statuses.filter(Boolean))
  if (unique.size > 1) throw new CrossColumnReorderError()

  const stmt = db.prepare('UPDATE kanban_cards SET sort_order=?, updated_at=? WHERE id=?')
  const now = Math.floor(Date.now() / 1000)
  db.transaction(() => {
    for (const u of updates) stmt.run(u.sort_order, now, u.id)
  })()
}

export function addComment(cardId: string, author: string, content: string): KanbanComment {
  const now = Math.floor(Date.now() / 1000)
  const info = getNoaDb().prepare(
    'INSERT INTO kanban_comments (card_id, author, content, created_at) VALUES (?, ?, ?, ?)'
  ).run(cardId, author, content, now)
  emitOrDefer({ type: 'kanban', id: cardId, action: 'comment' })
  return { id: Number(info.lastInsertRowid), card_id: cardId, author, content, created_at: now }
}

export function listComments(cardId: string): KanbanComment[] {
  return getNoaDb().prepare(
    'SELECT * FROM kanban_comments WHERE card_id=? ORDER BY created_at ASC'
  ).all(cardId) as KanbanComment[]
}

// ---------------------------------------------------------------------------
// Archive sweep (AC-4)
// ---------------------------------------------------------------------------

/**
 * Auto-archive done cards older than the retention window (card 48a92d27).
 *
 * Age = `COALESCE(last_moved, updated_at)`: last_moved is the accurate
 * moved-to-done epoch when set, but ~half of the historical done cards predate
 * the last_moved column (bulk migrations never wrote it) and carry a NULL there.
 * Strict `last_moved < cut` would leave those ~300 legacy rows unarchived
 * forever (a near-no-op -7% payload cut); the updated_at fallback retires them
 * too (-43%). A done card with NULL last_moved has not had a status/assignee
 * change since the column was added, so its updated_at is a safe age proxy --
 * a genuinely recent done card always has last_moved set and is kept.
 *
 * Idempotent: `archived_at IS NULL OR archived_at = 0` (NOT_ARCHIVED_SQL) means a
 * re-run touches zero already-archived rows. Reversible via unarchiveCard. This
 * is both the recurring daily tick AND the one-time backfill -- the first run
 * after deploy retires the accumulated long tail, every later run trims new
 * arrivals so the board cannot re-bloat. Only `status='done'` is ever archived.
 * Archiving counts as a movement, so last_moved is stamped alongside archived_at.
 */
export function runArchiveSweep(): { archived: number } {
  const threshold = Math.floor(Date.now() / 1000) - DONE_ARCHIVE_DAYS * 86400
  const result = getNoaDb().prepare(
    `UPDATE kanban_cards SET archived_at=unixepoch(), updated_at=unixepoch(), last_moved=unixepoch()
     WHERE status='done' AND (archived_at IS NULL OR archived_at = 0) AND COALESCE(last_moved, updated_at) < ?`
  ).run(threshold)
  return { archived: result.changes }
}

// ---------------------------------------------------------------------------
// Column management (AC-9, AC-10)
// ---------------------------------------------------------------------------

export function listColumns(): BoardColumn[] {
  return getNoaDb().prepare(
    'SELECT * FROM board_columns ORDER BY sort_order ASC'
  ).all() as BoardColumn[]
}

export function createColumn(label: string, sortOrder?: number): BoardColumn {
  const db = getNoaDb()
  const now = Math.floor(Date.now() / 1000)
  const id = `custom-${randomUUID().slice(0, 8)}`
  const maxRow = db.prepare('SELECT MAX(sort_order) as m FROM board_columns').get() as { m: number | null }
  const finalSortOrder = sortOrder ?? (maxRow?.m ?? 0) + 1.0

  db.prepare(
    'INSERT INTO board_columns (id, label, sort_order, is_terminal, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)'
  ).run(id, label, finalSortOrder, now, now)

  invalidateColumnsCache()
  emitOrDefer({ type: 'board', id, action: 'column_created' })

  return { id, label, sort_order: finalSortOrder, is_terminal: 0, created_at: now, updated_at: now }
}

export function renameColumn(id: string, label: string): boolean {
  const now = Math.floor(Date.now() / 1000)
  const changed = getNoaDb().prepare(
    'UPDATE board_columns SET label=?, updated_at=? WHERE id=?'
  ).run(label, now, id).changes > 0
  if (changed) emitOrDefer({ type: 'board', id, action: 'column_renamed' })
  return changed
}

export function reorderColumns(updates: Array<{ id: string; sort_order: number }>): void {
  if (updates.length === 0) return
  const db = getNoaDb()
  const stmt = db.prepare('UPDATE board_columns SET sort_order=?, updated_at=? WHERE id=?')
  const now = Math.floor(Date.now() / 1000)
  db.transaction(() => {
    for (const u of updates) stmt.run(u.sort_order, now, u.id)
  })()
}

export function deleteColumn(id: string): boolean {
  if (BUILTIN_COLUMNS.has(id)) throw new BuiltinColumnError(id)

  const db = getNoaDb()
  const col = db.prepare('SELECT id FROM board_columns WHERE id=?').get(id) as { id: string } | undefined
  if (!col) return false

  const activeCount = (db.prepare(
    'SELECT COUNT(*) as n FROM kanban_cards WHERE status=? AND archived_at IS NULL'
  ).get(id) as { n: number }).n
  if (activeCount > 0) throw new ColumnNotEmptyError(id)

  db.prepare('DELETE FROM board_columns WHERE id=?').run(id)
  invalidateColumnsCache()
  return true
}

// ---------------------------------------------------------------------------
// W0b gap-fill exports (route-wiring prerequisites)
// ---------------------------------------------------------------------------

export function listProjects(): string[] {
  const rows = getNoaDb().prepare(
    "SELECT DISTINCT project FROM kanban_cards WHERE project IS NOT NULL AND project != '' AND archived_at IS NULL ORDER BY project"
  ).all() as Array<{ project: string }>
  return rows.map((r) => r.project)
}

export function markCardDispatched(id: string): boolean {
  const now = Math.floor(Date.now() / 1000)
  return getNoaDb().prepare('UPDATE kanban_cards SET dispatched_at=COALESCE(dispatched_at, ?) WHERE id=?').run(now, id).changes > 0
}

export interface HeartbeatKanbanSummary {
  urgent: KanbanCard[]
  in_progress: KanbanCard[]
  waiting: KanbanCard[]
}

export function listKanbanCardsSummary(): Array<{ id: string; title: string; status: string; assignee: string | null; priority: string; priority_score: number | null }> {
  // Attention order (card 65afc67e): within each column the lowest priority_score
  // (1 = top) comes first; parked/legacy NULLs sort last so they never lead.
  return getNoaDb().prepare(
    `SELECT id, title, status, assignee, priority, priority_score FROM kanban_cards
     WHERE archived_at IS NULL ORDER BY status, priority_score IS NULL, priority_score ASC, sort_order ASC`
  ).all() as Array<{ id: string; title: string; status: string; assignee: string | null; priority: string; priority_score: number | null }>
}

export function getHeartbeatKanbanSummary(): HeartbeatKanbanSummary {
  const db = getNoaDb()
  // Attention order (card 65afc67e): lowest priority_score first (1 = top). The
  // parked 'icebox' lane is excluded everywhere -- it never demands attention.
  const ORDER = 'ORDER BY priority_score IS NULL, priority_score ASC, sort_order ASC'
  const urgent = db.prepare(
    `SELECT * FROM kanban_cards WHERE archived_at IS NULL AND priority = 'urgent' AND status NOT IN ('done','icebox') ${ORDER}`
  ).all() as KanbanCard[]
  const in_progress = db.prepare(
    `SELECT * FROM kanban_cards WHERE archived_at IS NULL AND status = 'in_progress' ${ORDER}`
  ).all() as KanbanCard[]
  const waiting = db.prepare(
    `SELECT * FROM kanban_cards WHERE archived_at IS NULL AND status = 'waiting' ${ORDER}`
  ).all() as KanbanCard[]
  return { urgent, in_progress, waiting }
}
