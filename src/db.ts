import Database from 'better-sqlite3'
import { join, sep, basename } from 'node:path'
import { existsSync, mkdirSync, readFileSync, renameSync, chmodSync, openSync, closeSync, realpathSync, statSync } from 'node:fs'
import { STORE_DIR, DB_FILENAME, PROJECT_ROOT, canonicalAgentId } from './config.js'
import { assertSandboxIsolation } from './sandbox-guard.js'
import { logger } from './logger.js'
import { emitDashboardEvent, type DashboardEvent } from './event-bus.js'
import { priorityForColumn, columnTypeIsInteger, type PriorityValue } from './priority.js'
import { resolveNoaDbPath } from './db-path.js'
import { migrateGateTables } from './web/gate-db.js'
import { migrateAgentTokenTable } from './web/agent-token-registry.js'
import { migrateAckRegistry } from './web/ack-registry.js'
import { migrateCuratorVerdicts } from './curator-verdicts.js'
import { migrateTelemetryTables } from './web/telemetry.js'
import { migrateReleaseLedger } from './web/release-ledger.js'
import { migrateLifeRpgTables } from './web/life-rpg.js'

let db: Database.Database

// Cached storage type of agent_messages.priority (card 88849f24). The column is
// TEXT on claudeclaw.db and INTEGER on noa.db; the write side must persist the
// matching representation (TEXT is CHECK-constrained, so a number would 500).
// Probed lazily once per DB handle via PRAGMA table_info and reset on every
// initDatabase so a cutover (new handle) re-detects.
let agentMessagePriorityIsInteger: boolean | undefined

let txEventBuffer: DashboardEvent[] | null = null

function emitOrDefer(event: DashboardEvent): void {
  if (txEventBuffer) txEventBuffer.push(event)
  else emitDashboardEvent(event)
}

// Lock the DB file and its sidecars (WAL, SHM, rollback journal) down to
// owner-only. better-sqlite3 opens the main file with the process umask
// (typically 0o644), which leaves a TOCTOU window where any other local
// process -- malicious npm postinstall, rogue shell script, unrelated
// tool running under the operator's UID -- can open() it for read BEFORE
// we narrow the mode. The narrowed chmod would not revoke an already-
// opened fd. Defense in depth:
//   (1) Pre-create the main DB file via openSync('wx', 0o600) so better-
//       sqlite3 inherits the tight mode on fresh installs and the race
//       window is closed entirely.
//   (2) After Database() + PRAGMA wal, chmod the sidecars (WAL/SHM/
//       journal) -- they were created during the pragma call at umask.
//       This path also fixes older installs whose files sit at 0o644.
// Exported for tests: lets db.test.ts verify the 0o644 -> 0o600 narrowing on a
// throwaway temp file without touching the live vault (store/noa.db).
export function tightenDbPermissions(dbPath: string): void {
  const sidecars = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}-journal`]
  for (const path of sidecars) {
    if (!existsSync(path)) continue
    try { chmodSync(path, 0o600) } catch (err) {
      logger.warn({ err, path }, 'Failed to tighten DB file permissions')
    }
  }
}

// dbPathOverride is for tests: pass ':memory:' (or a temp path) to open an
// isolated database instead of the real store/noa.db. The file-precreate
// (openSync 'wx') and tightenDbPermissions steps are SKIPPED for an override --
// they only make sense for a real on-disk store file, and ':memory:' has no path
// to chmod. This keeps tests idempotent and stops them polluting the prod DB.
export function initDatabase(dbPathOverride?: string): void {
  const useOverride = dbPathOverride !== undefined
  if (!useOverride) mkdirSync(STORE_DIR, { recursive: true })
  // Idempotent re-init: close a previous handle before opening a new one
  // so repeated calls (tests, hot-reload, recovery paths) do not leak
  // the old better-sqlite3 fd.
  if (db) {
    try { db.close() } catch { /* already closed */ }
  }
  // The live DB path is store/noa.db (DB_FILENAME). NOA_DB_PATH can override it
  // (the noa.db cutover switch, card 88849f24). resolveNoaDbPath enforces a .db
  // suffix + project-root containment (rejects ../ escapes and out-of-root
  // absolutes); for an existing target we additionally realpath-check to defeat
  // symlink escape. A test override bypasses both (it picks its own path).
  const dbPath = useOverride
    ? dbPathOverride!
    : resolveNoaDbPath(process.env['NOA_DB_PATH'], PROJECT_ROOT, join(STORE_DIR, DB_FILENAME))
  // Guard: claudeclaw.db is the retired legacy vault (ENG-024). Reject it before
  // any file is touched so a stale NOA_DB_PATH misconfiguration fails loudly.
  if (!useOverride && basename(dbPath).toLowerCase() === 'claudeclaw.db') {
    throw new Error(
      'claudeclaw.db is retired (ENG-024). Unset NOA_DB_PATH to use the default store/noa.db.'
    )
  }
  if (!useOverride && process.env['NOA_DB_PATH']?.trim() && existsSync(dbPath)) {
    const realDb = realpathSync(dbPath)
    const realRoot = realpathSync(PROJECT_ROOT)
    const rootWithSep = realRoot.endsWith(sep) ? realRoot : realRoot + sep
    if (!realDb.startsWith(rootWithSep)) {
      throw new Error(`NOA_DB_PATH resolves via symlink outside the project root: ${process.env['NOA_DB_PATH']}`)
    }
  }
  // Sandbox isolation gate: abort if SANDBOX_ISOLATION=1 and the resolved
  // path is the live noa.db. Called unconditionally -- assertSandboxIsolation()
  // is a no-op when SANDBOX_ISOLATION !== '1', so useOverride does not bypass
  // the guard (a misconfigured NOA_DB_PATH=live-path + SANDBOX_ISOLATION=1
  // must still abort even when useOverride is true).
  assertSandboxIsolation(dbPath, PROJECT_ROOT)
  // Step 1: close the TOCTOU window on fresh installs. openSync with 'wx'
  // + 0o600 creates the file ONLY if it doesn't exist and sets the strict
  // mode atomically. better-sqlite3 then opens the existing file rather
  // than creating one at the default umask. Skipped for a test override.
  if (!useOverride && !existsSync(dbPath)) {
    try {
      closeSync(openSync(dbPath, 'wx', 0o600))
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      // EEXIST: a concurrent startup won the race and created it. The
      // tightenDbPermissions call below will correct its mode.
      if (code !== 'EEXIST') {
        logger.warn({ err, dbPath }, 'Pre-create of DB file failed, continuing; mode will be tightened post-open')
      }
    }
  }
  db = new Database(dbPath)
  // New handle: forget the previous DB's priority-column probe (card 88849f24).
  agentMessagePriorityIsInteger = undefined
  db.pragma('journal_mode = WAL')
  // ~16 agents + dashboard + watchdogs write concurrently; auto-retry on lock
  // instead of throwing "database is locked", and relax fsync (safe under WAL).
  db.pragma('busy_timeout = 5000')
  db.pragma('synchronous = NORMAL')
  // Enforce declared FOREIGN KEYs at runtime. In SQLite this is per-connection
  // and OFF by default; a declared FK is inert unless the connection opts in
  // (noa-db.ts does the same at its connection init). Today the only declared
  // FKs are the kanban_cards self-FKs (parent_id/depends_on -> id) with zero
  // orphans, so enabling it is a no-op for existing data; it also prepares this
  // handle -- which writes agent_messages.from_agent and (via
  // migrateAgentTokenTable) agent_tokens -- for the agents-FK landing (PR #1085,
  // card 7a0285b3 M3 FK-ON P2). The migrateTodoOwnerBond rebuild below toggles
  // this OFF inside its transaction and restores it to the previous value, which
  // is now ON, keeping that path compatible.
  db.pragma('foreign_keys = ON')
  if (!useOverride) tightenDbPermissions(dbPath)

  // scheduled_tasks mirrors the LIVE prod schema byte-for-byte (card b38c3231).
  // This DDL is the CANONICAL definition: the running scheduler
  // (noa-scheduler.ts) INSERTs rows shaped (id, agent, type, description,
  // prompt, schedule, next_run, status, created_at) and later the B-block
  // columns. Prod accreted the agent/type schema via a manual rebuild years
  // ago, so a fresh clean-room noa.db used to be born with the RETIRED
  // Telegram-era schema here (chat_id NOT NULL, no agent/type, a narrow status
  // CHECK) and boot-crashed on the first scheduler INSERT with "no column named
  // agent". Keeping this identical to live is what lets a clean-room deploy boot.
  // Deliberately NO CHECK on status: live carries 'deleted' alongside
  // 'active'/'paused', and a CHECK prod lacks would re-introduce the very
  // fresh-vs-prod drift this card removes. The B-block columns
  // (skip_if_busy..card_id) are also applied idempotently by
  // applyBBlockColumns() at scheduler start for older DBs created before them.
  db.exec(`
    CREATE TABLE IF NOT EXISTS scheduled_tasks (
      id TEXT PRIMARY KEY,
      agent TEXT NOT NULL,
      type TEXT NOT NULL,
      description TEXT,
      prompt TEXT NOT NULL,
      schedule TEXT NOT NULL,
      next_run INTEGER NOT NULL,
      last_run INTEGER,
      last_result TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      created_at INTEGER NOT NULL,
      skip_if_busy INTEGER NOT NULL DEFAULT 0,
      force_send INTEGER NOT NULL DEFAULT 0,
      direct_send INTEGER NOT NULL DEFAULT 0,
      layer2 INTEGER NOT NULL DEFAULT 0,
      target_session TEXT,
      card_id TEXT,
      one_shot INTEGER NOT NULL DEFAULT 0
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_status_next ON scheduled_tasks(status, next_run)`)

  // --- Conversation-continuity ledger (deterministic; P0 2026-06-02) ---
  // A durable ROLLING TRANSCRIPT of every channel turn -- inbound user messages
  // AND outbound replies -- per agent_id + chat_id. On a respawn (a fresh
  // --channels session with no memory of the live conversation) the SessionStart
  // replay hook injects the last ~20 turns of context PLUS highlights the open
  // question (the most recent inbound with no later outbound), so the fresh
  // session continues exactly where the connection dropped -- ZERO agent
  // discretion. Generic across all three channel agents (marveen/dia/erno-ba);
  // agent_id is derived from the session cwd so each session only sees its own
  // chat. Written by the settings.json hooks (UserPromptSubmit capture +
  // PostToolUse outbound). UNIQUE(...) makes inbound capture idempotent; outbound
  // rows carry message_id=NULL so they are never deduped against each other.
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      direction TEXT NOT NULL CHECK(direction IN ('in','out')),
      message_id TEXT,
      text TEXT,
      ts TEXT,
      created_at INTEGER NOT NULL,
      UNIQUE(agent_id, chat_id, direction, message_id)
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_convlog_agent ON conversation_log(agent_id, created_at)`)

  // --- Agent Messages ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      from_agent TEXT NOT NULL,
      to_agent TEXT NOT NULL,
      content TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','delivered','done','failed')),
      result TEXT,
      created_at INTEGER NOT NULL,
      delivered_at INTEGER,
      completed_at INTEGER,
      ack_expected INTEGER NOT NULL DEFAULT 0,
      priority TEXT NOT NULL DEFAULT 'normal' CHECK(priority IN ('low','normal','high','urgent')),
      in_reply_to INTEGER,
      delegation_depth INTEGER NOT NULL DEFAULT 0,
      delegation_parent_id INTEGER
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_agent_messages_status ON agent_messages(status, to_agent)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_agent_messages_created ON agent_messages(created_at)`)
  // Migration: add ack_expected to agent_messages (delivery ACK protocol, card
  // 1a99b7e2). Older installs created the table without it. Opt-in per message;
  // default 0 so nothing is tracked until a sender sets it (no cry-wolf).
  try {
    db.exec('ALTER TABLE agent_messages ADD COLUMN ack_expected INTEGER NOT NULL DEFAULT 0')
  } catch {
    // column already exists
  }
  // Migration: add priority to agent_messages (priority-based abandonment, card
  // 28d2179f). Default 'normal' keeps the legacy 60-min escalation for every
  // pre-existing row; only 'urgent'/'high' messages escalate sooner. The CHECK
  // references only its own column, so SQLite permits it in ADD COLUMN.
  try {
    db.exec("ALTER TABLE agent_messages ADD COLUMN priority TEXT NOT NULL DEFAULT 'normal' CHECK(priority IN ('low','normal','high','urgent'))")
  } catch {
    // column already exists
  }
  // Migration: add in_reply_to to agent_messages (ACK auto-correlation enabler,
  // card d4fe794f). Nullable, no default -> a plain message stays unthreaded
  // (NULL); only a reply carries the parent message id. Additive + fail-open so
  // pre-existing rows and senders that never set it keep working. The router /
  // ACK protocol (card 1a99b7e2) consumes it to auto-correlate a reply without
  // an explicit mark-done.
  try {
    db.exec('ALTER TABLE agent_messages ADD COLUMN in_reply_to INTEGER')
  } catch {
    // column already exists
  }
  // Migration: add delegation depth/parent to agent_messages (inter-agent
  // delegation loop/depth guard, card 3e80e203 / DA G-02). Additive + backward-safe:
  //   delegation_depth     -- hops from a Boss/user/scheduled root (NOT NULL DEFAULT 0
  //                           so pre-existing rows read as depth-0 roots).
  //   delegation_parent_id -- the TRIGGERING inbound message id the server derives the
  //                           depth from (NULL = root). Dedicated column, NOT in_reply_to:
  //                           in_reply_to is nullable reply-correlation, not a delegation
  //                           parent, so reusing it would under-count depth and false-
  //                           negative the guard on the DANGEROUS (cycle) side (spec §2.1b).
  try {
    db.exec('ALTER TABLE agent_messages ADD COLUMN delegation_depth INTEGER NOT NULL DEFAULT 0')
  } catch {
    // column already exists
  }
  try {
    db.exec('ALTER TABLE agent_messages ADD COLUMN delegation_parent_id INTEGER')
  } catch {
    // column already exists
  }

  // card 0ae61457 (A2): persist escalation timestamp so the in-process
  // escalationState Map can be restored after a restart -- preventing a stale
  // pending message from appearing as a "genuine first crossing" and triggering
  // a duplicate in-band alert to the main agent.
  try {
    db.exec('ALTER TABLE agent_messages ADD COLUMN last_escalated_at INTEGER')
  } catch {
    // column already exists
  }

  // Migration: add ack_at to agent_messages (recipient acknowledgement, card
  // 6e4cb7b3 GAP C). Nullable, no default -> an un-acked message stays NULL; the
  // recipient (or admin) stamps it once via PUT /api/messages/:id {status:'ack'}.
  // Additive + fail-open so pre-existing rows and the non-ack lifecycle are
  // unchanged. Pairs with the existing delivered_at column (ack implies delivery).
  try {
    db.exec('ALTER TABLE agent_messages ADD COLUMN ack_at INTEGER')
  } catch {
    // column already exists
  }

  // --- Pending Channel Requests (Slack channel opt-in workflow) ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS pending_channel_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      channel_name TEXT,
      user_id TEXT,
      requested_at INTEGER NOT NULL,
      resolved_at INTEGER,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','denied'))
    )
  `)
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_pcr_agent_channel ON pending_channel_requests(agent, channel_id) WHERE status = 'pending'`)
  try { db.exec('ALTER TABLE pending_channel_requests ADD COLUMN resolved_at INTEGER') } catch { /* already exists */ }

  // --- Task Run History ---
  // Log every scheduled-task firing so the dashboard overview's "tasksToday"
  // survives dashboard restarts. Replaces the old store/task-run-history.json
  // which had a plain read-modify-write race under concurrent/restart.
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      agent TEXT NOT NULL,
      ts INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_task_runs_ts ON task_runs(ts)`)

  // --- Pending Scheduled Task Retries ---
  // Busy-skipped scheduled tasks used to live in an in-memory Map. On a
  // dashboard restart (or crash), the queue was lost -- even though the
  // operator had asked for the task to run, it silently disappeared.
  // This table persists each busy-retry across restarts so nothing is
  // dropped. When a row crosses the alert threshold, the alerting layer
  // stamps alert_sent_at before each Telegram send and clears it on
  // delivery failure, yielding at-least-once delivery with no double-
  // alerting on concurrent ticks. The scheduler itself never abandons:
  // it keeps retrying until the session frees up or the operator
  // cancels from the UI.
  db.exec(`
    CREATE TABLE IF NOT EXISTS pending_task_retries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_name TEXT NOT NULL,
      agent_name TEXT NOT NULL,
      first_attempt INTEGER NOT NULL,
      last_attempt INTEGER NOT NULL,
      attempt_count INTEGER NOT NULL DEFAULT 1,
      last_reason TEXT,
      alert_sent_at INTEGER,
      UNIQUE(task_name, agent_name)
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_pending_retries_first_attempt ON pending_task_retries(first_attempt)`)

  db.exec(`
    CREATE TABLE IF NOT EXISTS background_tasks (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      prompt TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'running' CHECK(status IN ('running','done','failed','timeout')),
      tmux_session TEXT,
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      output TEXT
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_bg_tasks_agent ON background_tasks(agent_id, status)`)

  // --- Token Usage Monitoring ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS token_usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent TEXT NOT NULL,
      session_id TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
      content_preview TEXT,
      tool_name TEXT,
      task_title TEXT,
      project TEXT
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_token_usage_agent ON token_usage(agent)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_token_usage_ts ON token_usage(timestamp)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_token_usage_agent_ts ON token_usage(agent, timestamp)`)
  // Deduplicate existing rows before creating unique index
  try {
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_token_usage_dedup ON token_usage(agent, session_id, timestamp, input_tokens, output_tokens)`)
  } catch {
    db.exec(`
      DELETE FROM token_usage WHERE id NOT IN (
        SELECT MIN(id) FROM token_usage
        GROUP BY agent, session_id, timestamp, input_tokens, output_tokens
      )
    `)
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_token_usage_dedup ON token_usage(agent, session_id, timestamp, input_tokens, output_tokens)`)
  }
  // Card bb4992dc: per-row model (so the cost rollup prices each row at its own
  // rate) + parent->child lineage (spawned_by = the orchestrating agent for a
  // workflow phantom child). Both additive, nullable, idempotent ALTERs -- legacy
  // rows keep NULL and the rollup falls back to the agent's configured model.
  try { db.exec('ALTER TABLE token_usage ADD COLUMN model TEXT') } catch { /* already exists */ }
  try { db.exec('ALTER TABLE token_usage ADD COLUMN spawned_by TEXT') } catch { /* already exists */ }

  db.exec(`
    CREATE TABLE IF NOT EXISTS token_usage_cursors (
      file_path TEXT PRIMARY KEY,
      last_line INTEGER NOT NULL DEFAULT 0,
      last_size INTEGER NOT NULL DEFAULT 0
    )
  `)

  // --- Idea Box ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS idea_box (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT,
      category TEXT NOT NULL DEFAULT 'Egyéb',
      status TEXT NOT NULL DEFAULT 'new' CHECK(status IN ('new','reviewed','kanban','rejected')),
      source TEXT NOT NULL DEFAULT 'manual',
      kanban_id TEXT,
      impact INTEGER,
      effort INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_idea_box_status ON idea_box(status)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_idea_box_category ON idea_box(category)`)
  // Card 9c089734: Impact/Effort scoring (1..5 or NULL). Additive, nullable,
  // idempotent ALTERs for the already-deployed idea_box table; legacy rows stay
  // unscored (NULL).
  try { db.exec('ALTER TABLE idea_box ADD COLUMN impact INTEGER') } catch { /* already exists */ }
  try { db.exec('ALTER TABLE idea_box ADD COLUMN effort INTEGER') } catch { /* already exists */ }

  // --- Tool Call Log (auto-recorder) ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS tool_call_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      input_summary TEXT,
      success INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_tool_log_session ON tool_call_log(session_id, created_at)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_tool_log_ts ON tool_call_log(created_at)`)

  // --- Guard event log (SEC-030 / card 90c8c74b) ---
  // Records every AIDefence evaluation on both filter call sites so the
  // false-positive question can be answered from data. Content is NEVER stored
  // (excerpt field explicitly excluded); only a keyed HMAC of the trimmed content
  // is kept (so equality can be tested without the content being recoverable).
  // Retention: 180 days (card SEC-100b, raised from 90; separate sweep -- must
  // NOT be caught by the 7-day agent_messages sweep, which would destroy the
  // denominator).
  db.exec(`
    CREATE TABLE IF NOT EXISTS guard_events (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at    INTEGER NOT NULL,
      mechanism     TEXT NOT NULL,
      route         TEXT NOT NULL,
      verdict       TEXT NOT NULL,
      from_agent    TEXT,
      to_agent      TEXT,
      pattern_ids   TEXT,
      max_severity  TEXT,
      finding_count INTEGER NOT NULL DEFAULT 0,
      content_hash  TEXT NOT NULL,
      content_len   INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_guard_events_ts ON guard_events(created_at)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_guard_events_verdict ON guard_events(mechanism, verdict, created_at)`)

  // --- To-Do widget (todo_items) ---
  // A focused daily-execution surface, separate from the kanban backlog. Two
  // owner-scoped lists (Claudia general/learning, Hibiki fitness). ALL CHECK
  // enums are set in this initial CREATE — widening a CHECK after the table
  // exists silently fails under better-sqlite3's default FK enforcement, so
  // kind='progress' (learning items) is included from the start (DM-AC1/AC3).
  // The owner enum carries 'bond' from the start for fresh installs; existing
  // DBs are widened by migrateTodoOwnerBond below (card 2f7cd951).
  // Timestamps are epoch-SECONDS, always server-stamped (DM-AC2).
  db.exec(`
    CREATE TABLE IF NOT EXISTS todo_items (
      id            TEXT PRIMARY KEY,
      owner         TEXT NOT NULL CHECK(owner IN ('claudia','hibiki','bond')),
      section       TEXT CHECK(section IN ('general','learning','fitness')),
      kind          TEXT CHECK(kind IN ('task','habit','metric','progress')),
      title         TEXT NOT NULL,
      detail        TEXT,
      done          INTEGER NOT NULL DEFAULT 0,
      status        TEXT,
      target_val    REAL,
      actual_val    REAL,
      sort_order    REAL,
      last_progress_at INTEGER,
      progress_note TEXT,
      created_at    INTEGER NOT NULL,
      updated_at    INTEGER NOT NULL,
      done_at       INTEGER
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_todo_owner ON todo_items(owner, created_at)`)

  // Widen the owner CHECK on existing DBs to admit 'bond' (card 2f7cd951). The
  // CREATE above no-ops on an already-existing table, so a live DB keeps the
  // narrow CHECK and owner='bond' writes would 400 forever; a table rebuild is
  // required. Dedicated, unit-tested function for the same reason as the kanban
  // someday migration. Defensive: a failure logs but never bricks boot.
  try {
    migrateTodoOwnerBond(db)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[db] todo_items bond-owner migration failed:', msg)
  }

  // Mechanical merge-gate enforcement tables (card fa11eb63). Additive
  // CREATE-IF-NOT-EXISTS + indexes, no FK, so it is a no-op on an existing DB
  // and can never break boot. Defensive: a failure logs but never bricks boot.
  try {
    migrateGateTables(db)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[db] gate tables migration failed:', msg)
  }

  // Per-agent capability token registry (card b1ce5118). Additive
  // CREATE-IF-NOT-EXISTS + indexes, no FK, so it is a no-op on an existing DB
  // and can never break boot. Defensive: a failure logs but never bricks boot.
  try {
    migrateAgentTokenTable(db)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[db] agent-token table migration failed:', msg)
  }

  // ACK-capability V2 runtime registry (card 83b7ec10). Additive
  // CREATE-IF-NOT-EXISTS, no FK -> no-op on an existing DB, never bricks boot.
  try {
    migrateAckRegistry(db)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[db] ack registry migration failed:', msg)
  }

  // Curator-verdikt persistence (card 81a912dc). Additive, no FK, no-op on
  // existing DB, never bricks boot.
  try {
    migrateCuratorVerdicts(db)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[db] curator_verdicts migration failed:', msg)
  }

  // P0 telemetry event bus (card 8b3b0408). Append-only event log + daily rollup.
  try {
    migrateTelemetryTables(db)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[db] telemetry migration failed:', msg)
  }

  // P9 release-ledger schema + sanctioned-write trigger guard (card 2efcb439).
  // Additive CREATE IF NOT EXISTS, no FK, idempotent on every boot. The trigger
  // guard (Inv-7) is recreated via DROP + CREATE so its body stays current.
  try {
    migrateReleaseLedger(db)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[db] release_ledger migration failed:', msg)
  }
  try {
    migrateLifeRpgTables(db)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[db] life_rpg migration failed:', msg)
  }

  // Topic-status table (card eaa623a9). Curator-emitted closed/open round
  // tracking; hot-cache-refresh reads this to surface a one-glance status block
  // at session start so closed decisions are never re-opened. Additive,
  // CREATE-IF-NOT-EXISTS, no FK, no-op on existing DB, never bricks boot.
  db.exec(`
    CREATE TABLE IF NOT EXISTS topic_status (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id   TEXT NOT NULL,
      status     TEXT NOT NULL CHECK(status IN ('closed','open')),
      topic      TEXT NOT NULL,
      source_ref TEXT,
      blocker    TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_ts_agent ON topic_status(agent_id, status, updated_at)`)

  // One-shot migration from the old JSON file (which had a read-modify-write
  // race). Import rows if they exist, then rename the file so we don't keep
  // re-importing. Wrapped in a transaction so a crash mid-import is safe.
  migrateTaskRunsFromJson()
}

// Widen todo_items.owner CHECK to include 'bond' via a table rebuild (card
// 2f7cd951). Modelled on migrateKanbanCardsSomeday: idempotent (skips if the
// CHECK already admits bond, or the table doesn't exist yet), atomic, with
// foreign_keys toggled OFF *outside* the transaction (the pragma is a no-op
// inside one). todo_items has no FK today, but we follow the canonical SQLite
// recipe and assert row-count parity before COMMIT so a partial copy aborts.
export function migrateTodoOwnerBond(db: Database.Database): void {
  const current = db.prepare("SELECT sql FROM sqlite_master WHERE name='todo_items'").get() as { sql: string } | undefined
  if (!current?.sql) return // fresh install — CREATE already carries 'bond'
  const hasBond = !!current.sql.match(/CHECK\s*\(\s*owner\s+IN\s*\([^)]*'bond'[^)]*\)\s*\)/i)
  if (hasBond) return

  const prevForeignKeys = db.pragma('foreign_keys', { simple: true })
  db.pragma('foreign_keys = OFF')
  try {
    const rebuild = db.transaction(() => {
      const before = (db.prepare('SELECT COUNT(*) AS c FROM todo_items').get() as { c: number }).c
      db.exec('DROP TABLE IF EXISTS todo_items_new')
      db.exec(`
        CREATE TABLE todo_items_new (
          id            TEXT PRIMARY KEY,
          owner         TEXT NOT NULL CHECK(owner IN ('claudia','hibiki','bond')),
          section       TEXT CHECK(section IN ('general','learning','fitness')),
          kind          TEXT CHECK(kind IN ('task','habit','metric','progress')),
          title         TEXT NOT NULL,
          detail        TEXT,
          done          INTEGER NOT NULL DEFAULT 0,
          status        TEXT,
          target_val    REAL,
          actual_val    REAL,
          sort_order    REAL,
          last_progress_at INTEGER,
          progress_note TEXT,
          created_at    INTEGER NOT NULL,
          updated_at    INTEGER NOT NULL,
          done_at       INTEGER
        );
        INSERT INTO todo_items_new (rowid, id, owner, section, kind, title, detail, done, status,
          target_val, actual_val, sort_order, last_progress_at, progress_note, created_at, updated_at, done_at)
          SELECT rowid, id, owner, section, kind, title, detail, done, status,
          target_val, actual_val, sort_order, last_progress_at, progress_note, created_at, updated_at, done_at FROM todo_items;
        DROP TABLE todo_items;
        ALTER TABLE todo_items_new RENAME TO todo_items;
      `)
      db.exec('CREATE INDEX IF NOT EXISTS idx_todo_owner ON todo_items(owner, created_at)')
      const after = (db.prepare('SELECT COUNT(*) AS c FROM todo_items').get() as { c: number }).c
      if (after !== before) {
        throw new Error(`todo_items bond rebuild row-count mismatch: ${before} -> ${after}`)
      }
    })
    rebuild()
  } finally {
    db.pragma(`foreign_keys = ${prevForeignKeys ? 'ON' : 'OFF'}`)
  }
}

function migrateTaskRunsFromJson(): void {
  const legacyPath = join(STORE_DIR, 'task-run-history.json')
  if (!existsSync(legacyPath)) return
  const existingCount = (db.prepare('SELECT COUNT(*) as c FROM task_runs').get() as { c: number }).c
  if (existingCount > 0) {
    // Already migrated in a previous run. Rename the file out of the way if
    // still present so the migration doesn't keep re-running with zero effect.
    try { renameSync(legacyPath, `${legacyPath}.migrated`) } catch { /* fine */ }
    return
  }
  try {
    const raw = readFileSync(legacyPath, 'utf-8')
    const arr = JSON.parse(raw)
    if (!Array.isArray(arr)) return
    const insert = db.prepare('INSERT INTO task_runs (name, agent, ts) VALUES (?, ?, ?)')
    const tx = db.transaction((rows: unknown[]) => {
      for (const e of rows) {
        if (!e || typeof e !== 'object') continue
        const { name, agent, ts } = e as { name?: unknown; agent?: unknown; ts?: unknown }
        if (typeof name !== 'string' || typeof agent !== 'string' || typeof ts !== 'number') continue
        insert.run(name, agent, ts)
      }
    })
    tx(arr)
    try { renameSync(legacyPath, `${legacyPath}.migrated`) } catch { /* fine */ }
  } catch { /* corrupt file, skip */ }
}

export function getDb(): Database.Database {
  return db
}

// --- Background tasks ---

export interface BackgroundTask {
  id: string
  agent_id: string
  prompt: string
  status: 'running' | 'done' | 'failed' | 'timeout'
  tmux_session: string | null
  started_at: number
  finished_at: number | null
  output: string | null
}

export function createBackgroundTaskAtomic(id: string, agentId: string, prompt: string, tmuxSession: string, maxConcurrent: number): BackgroundTask | null {
  const now = Math.floor(Date.now() / 1000)
  const result = db.transaction(() => {
    const running = (db.prepare("SELECT COUNT(*) as c FROM background_tasks WHERE agent_id = ? AND status = 'running'").get(agentId) as { c: number }).c
    if (running >= maxConcurrent) return null
    db.prepare('INSERT INTO background_tasks (id, agent_id, prompt, status, tmux_session, started_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, agentId, prompt, 'running', tmuxSession, now)
    return { id, agent_id: agentId, prompt, status: 'running' as const, tmux_session: tmuxSession, started_at: now, finished_at: null, output: null }
  })()
  return result
}

export function getRunningBackgroundTasks(): BackgroundTask[] {
  return db.prepare("SELECT * FROM background_tasks WHERE status = 'running'").all() as BackgroundTask[]
}

export function finishBackgroundTask(id: string, status: 'done' | 'failed' | 'timeout', output: string | null): void {
  const now = Math.floor(Date.now() / 1000)
  db.prepare('UPDATE background_tasks SET status = ?, finished_at = ?, output = ? WHERE id = ?')
    .run(status, now, output, id)
}

export function getBackgroundTasks(agentId?: string, includeFinished = false): BackgroundTask[] {
  if (agentId) {
    const sql = includeFinished
      ? 'SELECT * FROM background_tasks WHERE agent_id = ? ORDER BY started_at DESC LIMIT 50'
      : "SELECT * FROM background_tasks WHERE agent_id = ? AND status = 'running' ORDER BY started_at DESC"
    return db.prepare(sql).all(agentId) as BackgroundTask[]
  }
  const sql = includeFinished
    ? 'SELECT * FROM background_tasks ORDER BY started_at DESC LIMIT 50'
    : "SELECT * FROM background_tasks WHERE status = 'running' ORDER BY started_at DESC"
  return db.prepare(sql).all() as BackgroundTask[]
}

export function getBackgroundTask(id: string): BackgroundTask | undefined {
  return db.prepare('SELECT * FROM background_tasks WHERE id = ?').get(id) as BackgroundTask | undefined
}

export function countRunningBackgroundTasks(agentId: string): number {
  return (db.prepare("SELECT COUNT(*) as c FROM background_tasks WHERE agent_id = ? AND status = 'running'").get(agentId) as { c: number }).c
}

export function markOrphanedTasksFailed(): number {
  const now = Math.floor(Date.now() / 1000)
  const info = db.prepare("UPDATE background_tasks SET status = 'failed', finished_at = ?, output = '(orphaned on restart)' WHERE status = 'running'")
    .run(now)
  return info.changes
}

// NOTE (card b38c3231): the retired Telegram-era scheduled-task CRUD
// (createTask/getDueTasks/updateTaskAfterRun/listTasks/deleteTask/pauseTask/
// resumeTask/getTask/updateTask + a chat_id-shaped ScheduledTask interface)
// lived here and was removed. It was dead code -- no production caller imported
// it from db.js -- and every statement targeted the obsolete chat_id schema,
// so it would have thrown against the reconciled agent/type table. The LIVE
// scheduler CRUD is noa-scheduler.ts (agent/type shape); getActiveScheduledTaskCount
// below is the only task-table reader db.ts still owns.

// Start of the current calendar day in the server's local TZ (Europe/Budapest).
// Done cards last touched before this are auto-archived, so the board's "Kész"
// column only shows what was completed today.
function startOfTodayEpoch(): number {
  const d = new Date()
  d.setHours(0, 0, 0, 0)
  return Math.floor(d.getTime() / 1000)
}

// ===== To-Do widget time helpers =====

// Server-side epoch-seconds stamp. The SINGLE source for every todo_items
// timestamp so INSERT/UPDATE call-sites can never disagree on units (PR #126
// lesson: a mixed ms/s column silently breaks the day-boundary comparison).
export function nowEpochS(): number {
  return Math.floor(Date.now() / 1000)
}

// The To-Do widget's daily-reset boundary: 03:00 wall-clock Europe/Budapest.
// 03:00 is deliberately OUTSIDE the DST-ambiguous 02:00-03:00 window, so the
// boundary instant is unambiguous on both transition nights.
const TODO_TZ = 'Europe/Budapest'
const TODO_DAY_OFFSET_HOURS = 3 // 03:00

// UTC offset (seconds, positive east of UTC) that `tz` has at a given instant,
// derived via Intl — never a hardcoded constant, so it tracks CET<->CEST.
function tzOffsetSeconds(tz: string, instant: Date): number {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false, hourCycle: 'h23',
  })
  const parts = fmt.formatToParts(instant)
  const get = (t: string): number => Number(parts.find((p) => p.type === t)!.value)
  const asIfUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'))
  return Math.round((asIfUtc - instant.getTime()) / 1000)
}

// Epoch-seconds of "03:00 wall-clock Budapest" on the given calendar date. The
// naive 03:00 instant is never in the DST gap, so the offset lookup is unambiguous.
function budapestBoundaryEpoch(year: number, month: number, day: number): number {
  const naiveUtcMs = Date.UTC(year, month - 1, day, TODO_DAY_OFFSET_HOURS, 0, 0)
  const offset = tzOffsetSeconds(TODO_TZ, new Date(naiveUtcMs))
  return Math.floor(naiveUtcMs / 1000) - offset
}

// dayBucket(epoch): epoch-seconds of the start of the "day" (the 03:00 Budapest
// boundary at or before the timestamp) containing the given instant. This is the
// ONLY definition of the today/carried boundary (DB-AC1). DST-aware (DB-AC3): the
// UTC instant of "03:00 Budapest" shifts by one hour across CET<->CEST, computed
// from Intl, NOT a fixed UTC offset. Idempotent: dayBucket(dayBucket(x))==dayBucket(x).
export function dayBucket(epochSeconds: number): number {
  const d = new Date(epochSeconds * 1000)
  // Budapest calendar date of the instant (date only, no hour ambiguity).
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: TODO_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  })
  const [year, month, day] = fmt.format(d).split('-').map(Number)
  let boundary = budapestBoundaryEpoch(year, month, day)
  if (epochSeconds < boundary) {
    // Before today's 03:00 -> belongs to the previous calendar day's bucket.
    // Step the date back in pure UTC date arithmetic (no tz, so a "day" is never
    // stretched/shrunk by DST here).
    const prev = new Date(Date.UTC(year, month - 1, day))
    prev.setUTCDate(prev.getUTCDate() - 1)
    boundary = budapestBoundaryEpoch(prev.getUTCFullYear(), prev.getUTCMonth() + 1, prev.getUTCDate())
  }
  return boundary
}

// Epoch-MS of "00:00 wall-clock Europe/Budapest" (calendar midnight) for the
// Budapest day containing `nowMs`. This is the overview's "today" boundary
// (WELL-027 C4b): pinned to Budapest EXPLICITLY so the figure is stable
// regardless of the server's ambient TZ, unlike `new Date().setHours(0,0,0,0)`
// which follows the process-local zone. DST-aware: the UTC instant of "00:00
// Budapest" shifts by one hour across CET<->CEST, derived from Intl, not a
// fixed offset. Midnight is never inside the 02:00-03:00 spring-forward gap, so
// the offset lookup is unambiguous.
export function startOfBudapestDayMs(nowMs: number): number {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: TODO_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  })
  const [year, month, day] = fmt.format(new Date(nowMs)).split('-').map(Number)
  const naiveUtcMs = Date.UTC(year, month - 1, day, 0, 0, 0)
  const offset = tzOffsetSeconds(TODO_TZ, new Date(naiveUtcMs))
  return naiveUtcMs - offset * 1000
}


// ===== To-Do widget (todo_items) =====

export type TodoOwner = 'claudia' | 'hibiki' | 'bond'
export type TodoSection = 'general' | 'learning' | 'fitness'
export type TodoKind = 'task' | 'habit' | 'metric' | 'progress'

export interface TodoItem {
  id: string
  owner: TodoOwner
  section: TodoSection | null
  kind: TodoKind | null
  title: string
  detail: string | null
  done: number
  status: string | null
  target_val: number | null
  actual_val: number | null
  sort_order: number | null
  last_progress_at: number | null
  progress_note: string | null
  created_at: number
  updated_at: number
  done_at: number | null
}

// Fields an agent POST may set when creating/editing. Timestamps (created_at,
// updated_at, done_at) and `done` are server-controlled and never read from the
// request body (DM-AC2).
export interface TodoWriteFields {
  section?: TodoSection | null
  kind?: TodoKind | null
  title?: string
  detail?: string | null
  status?: string | null
  target_val?: number | null
  actual_val?: number | null
  sort_order?: number | null
  progress_note?: string | null
}

export function createTodoItem(item: TodoWriteFields & { id: string; owner: TodoOwner }): void {
  const now = nowEpochS()
  db.prepare(
    `INSERT INTO todo_items
       (id, owner, section, kind, title, detail, done, status, target_val, actual_val,
        sort_order, last_progress_at, progress_note, created_at, updated_at, done_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, NULL, ?, ?, ?, NULL)`
  ).run(
    item.id, item.owner, item.section ?? null, item.kind ?? 'task', item.title ?? '',
    item.detail ?? null, item.status ?? null, item.target_val ?? null, item.actual_val ?? null,
    item.sort_order ?? null, item.progress_note ?? null, now, now,
  )
}

export function getTodoItem(id: string): TodoItem | undefined {
  return db.prepare('SELECT * FROM todo_items WHERE id = ?').get(id) as TodoItem | undefined
}

// Active rows for an owner: everything EXCEPT items completed before today's
// bucket (TC-AC3 lazy archive — yesterday's done items just stop appearing; there
// is no archive column). Ordered for stable rendering.
export function listActiveTodos(owner: TodoOwner): TodoItem[] {
  const nowBucket = dayBucket(nowEpochS())
  return db.prepare(
    `SELECT * FROM todo_items
       WHERE owner = ? AND NOT (done = 1 AND done_at IS NOT NULL AND done_at < ?)
       ORDER BY sort_order IS NULL, sort_order ASC, created_at ASC`
  ).all(owner, nowBucket) as TodoItem[]
}

// Update agent-writable fields. Server stamps updated_at; ignores timestamp/done
// fields in the patch.
export function updateTodoItem(id: string, fields: TodoWriteFields): boolean {
  const cur = getTodoItem(id)
  if (!cur) return false
  const now = nowEpochS()
  const f = {
    section: fields.section ?? cur.section,
    kind: fields.kind ?? cur.kind,
    title: fields.title ?? cur.title,
    detail: fields.detail ?? cur.detail,
    status: fields.status ?? cur.status,
    target_val: fields.target_val ?? cur.target_val,
    actual_val: fields.actual_val ?? cur.actual_val,
    sort_order: fields.sort_order ?? cur.sort_order,
    progress_note: fields.progress_note ?? cur.progress_note,
  }
  return db.prepare(
    `UPDATE todo_items SET section=?, kind=?, title=?, detail=?, status=?, target_val=?,
       actual_val=?, sort_order=?, progress_note=?, updated_at=? WHERE id=?`
  ).run(f.section, f.kind, f.title, f.detail, f.status, f.target_val, f.actual_val,
    f.sort_order, f.progress_note, now, id).changes > 0
}

export function markTodoDone(id: string): boolean {
  const now = nowEpochS()
  return db.prepare(
    'UPDATE todo_items SET done=1, done_at=?, updated_at=? WHERE id=?'
  ).run(now, now, id).changes > 0
}

export function tickTodoProgress(id: string, progressNote: string | null): boolean {
  const now = nowEpochS()
  return db.prepare(
    'UPDATE todo_items SET last_progress_at=?, progress_note=?, updated_at=? WHERE id=?'
  ).run(now, progressNote, now, id).changes > 0
}

export function deleteTodoItem(id: string): boolean {
  return db.prepare('DELETE FROM todo_items WHERE id = ?').run(id).changes > 0
}

// Freshness sentinel (FS-AC1): seconds since the owner's most recent write, or
// null when the owner has no rows.
export function todoLastWriteAgoSeconds(owner: TodoOwner): number | null {
  const row = db.prepare(
    'SELECT MAX(updated_at) AS m FROM todo_items WHERE owner = ?'
  ).get(owner) as { m: number | null }
  if (row?.m == null) return null
  return nowEpochS() - row.m
}

// The N most recent dayBucket boundaries up to and including the current one,
// newest first. Steps bucket-by-bucket (NOT now - k*86400), so the 03:00 offset
// never drifts the window (FIT-AC5).
export function recentDayBuckets(count: number, now = nowEpochS()): number[] {
  const buckets: number[] = []
  let b = dayBucket(now)
  for (let i = 0; i < count; i++) {
    buckets.push(b)
    b = dayBucket(b - 1)
  }
  return buckets
}

// Derived 7-bucket training-adherence (FIT-AC5): count of the last 7 buckets in
// which Hibiki has at least one kind='habit' training item with status='done'.
// No stored streak column — computed from daily rows each read.
export function trainingAdherence(owner: TodoOwner, bucketCount = 7, now = nowEpochS()): { active: number; total: number } {
  const buckets = recentDayBuckets(bucketCount, now) // newest -> oldest
  const oldest = buckets[buckets.length - 1]
  const rows = db.prepare(
    `SELECT created_at FROM todo_items
       WHERE owner = ? AND kind = 'habit' AND status = 'done' AND created_at >= ?`
  ).all(owner, oldest) as Array<{ created_at: number }>
  const activeBuckets = new Set<number>()
  for (const r of rows) activeBuckets.add(dayBucket(r.created_at))
  let active = 0
  for (const b of buckets) if (activeBuckets.has(b)) active++
  return { active, total: bucketCount }
}

// --- Agent Messages ---

export interface AgentMessage {
  id: number
  from_agent: string
  to_agent: string
  content: string
  status: 'pending' | 'delivered' | 'done' | 'failed'
  result: string | null
  created_at: number
  delivered_at: number | null
  completed_at: number | null
  // 1 when the sender expects a receipt-ack (delegation / opt-in): the message
  // router records a pending-ack on successful inject so an undelivered/ignored
  // ACK-expected message is escalated. 0 (default) = best-effort, no tracking
  // (delivery ACK protocol, card 1a99b7e2).
  ack_expected: number
  // Escalation urgency for the delivery retry/abandonment policy (card 28d2179f).
  // Same enum as kanban_cards; 'normal' is the default and keeps the legacy 60-min
  // escalate-after. Higher urgency only shortens the ALERT timing, never the 6 h
  // hard-TTL -- see thresholdsForPriority in web/delivery-retry.ts.
  // TEXT enum on claudeclaw.db, migrated INTEGER (25/50/75/100) on noa.db. Read
  // sites normalize either form via toPriorityInt (card 88849f24).
  priority: PriorityValue
  // Sender-side parent: the id of the message this one replies to, or null for
  // an unthreaded message. Lets the router auto-correlate a reply to its ask
  // (ACK auto-correlation enabler, card d4fe794f). Additive + fail-open.
  in_reply_to: number | null
  // Delegation loop/depth guard (card 3e80e203). delegation_depth = hops from a
  // Boss/user/scheduled root (0 = root); the server derives it as
  // parent.delegation_depth + 1 from delegation_parent_id (the triggering inbound
  // message id, NULL = root). Server-derived, never client-trusted (anti-spoofing,
  // spec §2.2/AC2). Old rows default to depth 0 / parent NULL (backward-safe, AC7).
  delegation_depth: number
  delegation_parent_id: number | null
  // Recipient-acknowledgement timestamp (epoch seconds), or null if the message
  // has not been acked yet (card 6e4cb7b3 GAP C). Stamped once by the recipient
  // (to_agent) or an admin via PUT /api/messages/:id {status:'ack'}; acking an
  // already-acked message leaves the first ack_at in place (idempotent).
  ack_at: number | null
}

/**
 * Whether agent_messages.priority is an INTEGER column on the live DB (card
 * 88849f24). Probed once per handle from PRAGMA table_info and cached. Determines
 * which representation createAgentMessage persists so a write is valid against
 * both the pre-cutover TEXT (CHECK) column and the post-cutover INTEGER column.
 */
function isAgentMessagePriorityInteger(): boolean {
  if (agentMessagePriorityIsInteger === undefined) {
    const col = (db.prepare('PRAGMA table_info(agent_messages)').all() as Array<{ name: string; type: string }>)
      .find((c) => c.name === 'priority')
    agentMessagePriorityIsInteger = columnTypeIsInteger(col?.type)
  }
  return agentMessagePriorityIsInteger
}

export function createAgentMessage(
  from: string,
  to: string,
  content: string,
  ackExpected = false,
  priority: PriorityValue = 'normal',
  inReplyTo: number | null = null,
  // Delegation loop/depth guard (card 3e80e203). Both are server-derived by the
  // route (never from the client payload); defaulting to the root values keeps
  // every non-delegation caller (0 = root, NULL = no parent) backward-safe.
  delegationDepth = 0,
  delegationParentId: number | null = null,
): AgentMessage {
  // Normalize legacy main-agent ids (marveen -> noa) at the single create choke
  // point (card 1413cd3e) so no new row is ever stored under a renamed id,
  // regardless of a stale caller/prompt. Without this a to='marveen' row routes
  // to the non-existent agent-marveen session, strands, and hard-fails at the 6h
  // TTL into a spurious "GIVEN UP" backstop alert.
  const from_canon = canonicalAgentId(from)
  const to_canon = canonicalAgentId(to)
  const now = Math.floor(Date.now() / 1000)
  const ack = ackExpected ? 1 : 0
  // Persist the representation matching the live column type: an integer for the
  // migrated noa.db column, the CHECK-safe tier string for the legacy TEXT column
  // (card 88849f24). The returned object reflects what was stored.
  const storedPriority = priorityForColumn(priority, isAgentMessagePriorityInteger())
  const info = db.prepare(
    'INSERT INTO agent_messages (from_agent, to_agent, content, status, created_at, ack_expected, priority, in_reply_to, delegation_depth, delegation_parent_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(from_canon, to_canon, content, 'pending', now, ack, storedPriority, inReplyTo, delegationDepth, delegationParentId)
  const id = Number(info.lastInsertRowid)
  emitOrDefer({ type: 'message', id: String(id), action: 'created' })
  return {
    id,
    from_agent: from_canon, to_agent: to_canon, content, status: 'pending',
    result: null, created_at: now, delivered_at: null, completed_at: null,
    ack_expected: ack, priority: storedPriority, in_reply_to: inReplyTo,
    delegation_depth: delegationDepth, delegation_parent_id: delegationParentId,
    ack_at: null,
  }
}

export function getPendingMessages(toAgent?: string): AgentMessage[] {
  if (toAgent) {
    return db.prepare("SELECT * FROM agent_messages WHERE status = 'pending' AND to_agent = ? ORDER BY created_at ASC")
      .all(toAgent) as AgentMessage[]
  }
  return db.prepare("SELECT * FROM agent_messages WHERE status = 'pending' ORDER BY created_at ASC")
    .all() as AgentMessage[]
}

export function getPendingMessageCount(): number {
  const row = db.prepare("SELECT COUNT(*) as cnt FROM agent_messages WHERE status = 'pending'")
    .get() as { cnt: number }
  return row.cnt
}

/**
 * Current status of each of the given message ids, as a Map (id -> status).
 * Ids with no row are simply absent from the map. Used by the delivery-sentinel
 * boot-fold (card 681f99b0) to reconcile outstanding pending-acks against the
 * message lifecycle. Chunked to stay under SQLite's bound-parameter limit even
 * though the live id set is tiny.
 */
export function getMessageStatusesByIds(ids: number[]): Map<number, string> {
  const out = new Map<number, string>()
  const CHUNK = 500
  for (let i = 0; i < ids.length; i += CHUNK) {
    const slice = ids.slice(i, i + CHUNK)
    if (slice.length === 0) continue
    const placeholders = slice.map(() => '?').join(',')
    const rows = db.prepare(`SELECT id, status FROM agent_messages WHERE id IN (${placeholders})`)
      .all(...slice) as { id: number; status: string }[]
    for (const r of rows) out.set(r.id, r.status)
  }
  return out
}

export function markMessageDelivered(id: number): boolean {
  const now = Math.floor(Date.now() / 1000)
  const changed = db.prepare("UPDATE agent_messages SET status = 'delivered', delivered_at = ? WHERE id = ?").run(now, id).changes > 0
  if (changed) emitOrDefer({ type: 'message', id: String(id), action: 'delivered' })
  return changed
}

export function markMessageDone(id: number, result?: string): boolean {
  const now = Math.floor(Date.now() / 1000)
  const changed = db.prepare("UPDATE agent_messages SET status = 'done', result = ?, completed_at = ? WHERE id = ?").run(result ?? null, now, id).changes > 0
  if (changed) emitOrDefer({ type: 'message', id: String(id), action: 'done' })
  return changed
}

export function markMessageFailed(id: number, error?: string): boolean {
  const now = Math.floor(Date.now() / 1000)
  const changed = db.prepare("UPDATE agent_messages SET status = 'failed', result = ?, completed_at = ? WHERE id = ?").run(error ?? null, now, id).changes > 0
  if (changed) emitOrDefer({ type: 'message', id: String(id), action: 'failed' })
  return changed
}

// Recipient acknowledgement (card 6e4cb7b3 GAP C). Stamps ack_at and, if not
// already set, delivered_at -- an ack implies the message reached the recipient.
// Idempotent: COALESCE keeps the FIRST ack_at / delivered_at on a re-ack, so a
// double-ack never rewrites the original receipt times. Returns false when the
// id does not exist (no row changed); the route maps that to a 404. The message
// STATUS is deliberately left untouched -- ack is an orthogonal receipt signal,
// not a terminal done/failed lifecycle transition.
export function markMessageAcked(id: number): boolean {
  const now = Math.floor(Date.now() / 1000)
  const changed = db.prepare(
    'UPDATE agent_messages SET ack_at = COALESCE(ack_at, ?), delivered_at = COALESCE(delivered_at, ?) WHERE id = ?'
  ).run(now, now, id).changes > 0
  if (changed) emitOrDefer({ type: 'message', id: String(id), action: 'acked' })
  return changed
}

export function listAgentMessages(limit = 50): AgentMessage[] {
  return db.prepare('SELECT * FROM agent_messages ORDER BY created_at DESC LIMIT ?').all(limit) as AgentMessage[]
}

// Default retention for agent_messages rows (card f1ea52c0, layer 3). A
// delivered/done/failed row is pure history past this, and a still-'pending'
// row this old is unambiguously abandoned -- the message-router's delivery
// hard-TTL gives up within hours, so 7 days is far beyond any live delivery
// window. Without a sweep the table grows without bound (thousands of delivered
// rows accumulated in prod; 89 eight-day-old rows were deleted by hand 06-22).
export const MESSAGE_RETENTION_SEC = 7 * 24 * 60 * 60

// Delete agent_messages whose created_at is older than the retention cutoff,
// across all statuses. Returns the number of rows removed. Cheap and
// opportunistic, mirroring sweepOrphanTaskStates; run on a low-frequency
// interval (see startMessageRetentionSweep). created_at is epoch SECONDS.
export function deleteOldMessages(nowSec: number, retentionSec: number = MESSAGE_RETENTION_SEC): number {
  const cutoff = nowSec - retentionSec
  return db.prepare('DELETE FROM agent_messages WHERE created_at < ?').run(cutoff).changes
}

// Count agent_messages that arrived via POST /api/messages (not coordinator-direct
// inserts). The coordinator writes directly to the DB under its own agent id, so
// filtering it out approximates route traffic. Used by the aiDefence liveness probe
// to distinguish "quiet period" from "guard pipeline dead".
export function countNonCoordinatorMessages(sinceSec: number, coordinatorId: string): number {
  const row = db.prepare(
    'SELECT COUNT(*) as cnt FROM agent_messages WHERE from_agent != ? AND created_at >= ?'
  ).get(coordinatorId, sinceSec) as { cnt: number }
  return row.cnt
}

// card 0ae61457 (A2): persist escalation timestamp for the pending-message
// router so the in-process escalationState Map survives server restarts.
export function updateMessageLastEscalatedAt(id: number, epochMs: number): void {
  db.prepare('UPDATE agent_messages SET last_escalated_at = ? WHERE id = ?').run(epochMs, id)
}

// Restore the escalation Map from pending messages that already have a recorded
// last_escalated_at. Called once at startup before startMessageRouter() so the
// router never re-fires an in-band alert for messages that were already escalated.
export function loadEscalationState(): Map<number, number> {
  const rows = db.prepare(
    "SELECT id, last_escalated_at FROM agent_messages WHERE status = 'pending' AND last_escalated_at IS NOT NULL"
  ).all() as Array<{ id: number; last_escalated_at: number }>
  const map = new Map<number, number>()
  for (const row of rows) map.set(row.id, row.last_escalated_at)
  return map
}

// System/automation participants that are not real conversation peers. They are
// excluded as THREAD rows in the dashboard sidebar (you don't chat with the
// heartbeat or the coordinator), but messages involving them still count toward
// the human/agent peer they are paired with (so a thread's count matches what
// getAgentConversation returns when you open it).
export const CHAT_SYSTEM_AGENTS = ['heartbeat', 'telegram-coordinator', 'channel-coordinator', 'system'] as const

const AGENT_MESSAGE_LIMIT_CAP = 200

// The actual last-N messages for ONE agent, filtered in SQL (NOT global-last-N
// then JS-filter -- that starved rarely-active agents' threads, dashboard bug
// 2026-06-03). `beforeId` pages older: pass the oldest id you already have to
// fetch the next-older batch (scroll-up pagination). Newest-first.
export function getAgentConversation(agent: string, limit = 50, beforeId?: number): AgentMessage[] {
  const cap = Math.min(Math.max(1, Math.floor(limit) || 1), AGENT_MESSAGE_LIMIT_CAP)
  if (beforeId !== undefined && Number.isFinite(beforeId)) {
    return db.prepare(
      'SELECT * FROM agent_messages WHERE (from_agent = ? OR to_agent = ?) AND id < ? ORDER BY created_at DESC, id DESC LIMIT ?'
    ).all(agent, agent, beforeId, cap) as AgentMessage[]
  }
  return db.prepare(
    'SELECT * FROM agent_messages WHERE (from_agent = ? OR to_agent = ?) ORDER BY created_at DESC, id DESC LIMIT ?'
  ).all(agent, agent, cap) as AgentMessage[]
}

export interface AgentThread {
  agent: string
  count: number
  lastMessage: AgentMessage | null
}

// One row per distinct conversation peer (from_agent OR to_agent), excluding
// CHAT_SYSTEM_AGENTS, each with its total message count and its most-recent
// message. Drives the dashboard sidebar. Recency is computed per-peer (max
// created_at) so a rarely-active peer's last message is never hidden behind the
// global recency window (the bug the JS-filter path had). Sorted newest-first.
export function getAgentConversationThreads(): AgentThread[] {
  const parties = db.prepare(`
    WITH parties AS (
      SELECT from_agent AS agent FROM agent_messages
      UNION
      SELECT to_agent AS agent FROM agent_messages
    )
    SELECT p.agent AS agent,
      (SELECT COUNT(*) FROM agent_messages m WHERE m.from_agent = p.agent OR m.to_agent = p.agent) AS count
    FROM parties p
  `).all() as { agent: string; count: number }[]

  const lastStmt = db.prepare(
    'SELECT * FROM agent_messages WHERE from_agent = ? OR to_agent = ? ORDER BY created_at DESC, id DESC LIMIT 1'
  )

  const system = new Set<string>(CHAT_SYSTEM_AGENTS)
  const threads: AgentThread[] = []
  for (const p of parties) {
    if (!p.agent || system.has(p.agent)) continue
    const lastMessage = (lastStmt.get(p.agent, p.agent) as AgentMessage | undefined) ?? null
    threads.push({ agent: p.agent, count: p.count, lastMessage })
  }
  threads.sort((a, b) => {
    const ca = a.lastMessage?.created_at ?? 0
    const cb = b.lastMessage?.created_at ?? 0
    if (cb !== ca) return cb - ca
    return (b.lastMessage?.id ?? 0) - (a.lastMessage?.id ?? 0) // tiebreak: newest id first
  })
  return threads
}

// --- Task Run History ---

export interface TaskRunEntry { name: string; agent: string; ts: number }

const TASK_RUN_TTL_MS = 30 * 24 * 60 * 60 * 1000

export function appendTaskRun(name: string, agent: string): void {
  const now = Date.now()
  db.prepare('INSERT INTO task_runs (name, agent, ts) VALUES (?, ?, ?)').run(name, agent, now)
  // Opportunistic TTL prune: cheap indexed DELETE, keeps the table bounded.
  db.prepare('DELETE FROM task_runs WHERE ts < ?').run(now - TASK_RUN_TTL_MS)
}

export function countTaskRunsBetween(fromTs: number, toTs?: number): number {
  if (toTs === undefined) {
    const row = db.prepare('SELECT COUNT(*) as c FROM task_runs WHERE ts >= ?').get(fromTs) as { c: number }
    return row.c
  }
  const row = db.prepare('SELECT COUNT(*) as c FROM task_runs WHERE ts >= ? AND ts < ?').get(fromTs, toTs) as { c: number }
  return row.c
}

export function getAgentMessage(id: number): AgentMessage | undefined {
  return db.prepare('SELECT * FROM agent_messages WHERE id = ?').get(id) as AgentMessage | undefined
}

export function getActiveScheduledTaskCount(): { count: number; nextRun: number | null } {
  const row = db
    .prepare("SELECT COUNT(*) as count, MIN(next_run) as next_run FROM scheduled_tasks WHERE status = 'active'")
    .get() as { count: number; next_run: number | null }
  return { count: row.count, nextRun: row.next_run }
}

// --- Pending scheduled-task retries ------------------------------------

export interface PendingTaskRetryRow {
  id: number
  task_name: string
  agent_name: string
  first_attempt: number
  last_attempt: number
  attempt_count: number
  last_reason: string | null
  alert_sent_at: number | null
}

/**
 * Insert a busy-skipped scheduled task into the retry queue if and only if
 * no row exists for the (task_name, agent_name) pair. Returns true on
 * insert, false if a row already existed. Used for the first "busy" hit
 * from the cron loop.
 */
export function insertPendingTaskRetryIfNew(
  taskName: string,
  agentName: string,
  now: number,
  reason: string,
): boolean {
  return db.prepare(`
    INSERT OR IGNORE INTO pending_task_retries
      (task_name, agent_name, first_attempt, last_attempt, attempt_count, last_reason)
    VALUES (?, ?, ?, ?, 1, ?)
  `).run(taskName, agentName, now, now, reason).changes > 0
}

/**
 * Update an existing retry row's last_attempt / attempt_count / last_reason.
 * Returns true if a row was updated, false if none existed (e.g. the
 * operator cancelled the row between a tick loading it and this call).
 * Used from the retry loop so a cancelled row isn't silently re-created.
 */
export function updatePendingTaskRetry(
  taskName: string,
  agentName: string,
  now: number,
  reason: string,
): boolean {
  return db.prepare(`
    UPDATE pending_task_retries
       SET last_attempt = ?,
           attempt_count = attempt_count + 1,
           last_reason = ?
     WHERE task_name = ? AND agent_name = ?
  `).run(now, reason, taskName, agentName).changes > 0
}

/** Back-compat shim used by tests written against the original upsert
 * semantics. Internal code should use the explicit insert-if-new /
 * update-if-exists pair above. */
export function upsertPendingTaskRetry(
  taskName: string,
  agentName: string,
  now: number,
  reason: string,
): void {
  if (!updatePendingTaskRetry(taskName, agentName, now, reason)) {
    insertPendingTaskRetryIfNew(taskName, agentName, now, reason)
  }
}

/** Clear the alert timestamp so the next tick is free to re-alert. Used
 * when a Telegram send failed after we stamped the row optimistically. */
export function clearPendingTaskRetryAlert(taskName: string, agentName: string): boolean {
  return db
    .prepare('UPDATE pending_task_retries SET alert_sent_at = NULL WHERE task_name = ? AND agent_name = ?')
    .run(taskName, agentName).changes > 0
}

export function listPendingTaskRetries(): PendingTaskRetryRow[] {
  return db
    .prepare('SELECT * FROM pending_task_retries ORDER BY first_attempt ASC')
    .all() as PendingTaskRetryRow[]
}

export function getPendingTaskRetry(taskName: string, agentName: string): PendingTaskRetryRow | undefined {
  return db
    .prepare('SELECT * FROM pending_task_retries WHERE task_name = ? AND agent_name = ?')
    .get(taskName, agentName) as PendingTaskRetryRow | undefined
}

export function deletePendingTaskRetry(taskName: string, agentName: string): boolean {
  return db
    .prepare('DELETE FROM pending_task_retries WHERE task_name = ? AND agent_name = ?')
    .run(taskName, agentName).changes > 0
}

export function deletePendingTaskRetryById(id: number): boolean {
  return db
    .prepare('DELETE FROM pending_task_retries WHERE id = ?')
    .run(id).changes > 0
}

export function markPendingTaskRetryAlert(taskName: string, agentName: string, ts: number): boolean {
  return db
    .prepare('UPDATE pending_task_retries SET alert_sent_at = ? WHERE task_name = ? AND agent_name = ? AND alert_sent_at IS NULL')
    .run(ts, taskName, agentName).changes > 0
}
// --- Pending Channel Requests ---

export interface PendingChannelRequest {
  id: number
  agent: string
  channel_id: string
  channel_name: string | null
  user_id: string | null
  requested_at: number
  status: 'pending' | 'approved' | 'denied'
}

export function upsertChannelRequest(agent: string, channelId: string, userId?: string): boolean {
  const now = Math.floor(Date.now() / 1000)
  const sevenDaysAgo = now - 7 * 86400
  const existing = db.prepare(
    "SELECT id FROM pending_channel_requests WHERE agent = ? AND channel_id = ? AND (status = 'pending' OR (status = 'denied' AND COALESCE(resolved_at, requested_at) > ?))"
  ).get(agent, channelId, sevenDaysAgo)
  if (existing) return false
  db.prepare(
    'INSERT INTO pending_channel_requests (agent, channel_id, user_id, requested_at, status) VALUES (?, ?, ?, ?, ?)'
  ).run(agent, channelId, userId ?? null, now, 'pending')
  return true
}

export function listPendingChannelRequests(agent: string): PendingChannelRequest[] {
  return db.prepare(
    "SELECT * FROM pending_channel_requests WHERE agent = ? AND status = 'pending' ORDER BY requested_at DESC"
  ).all(agent) as PendingChannelRequest[]
}

export function updateChannelRequestStatus(id: number, status: 'approved' | 'denied'): boolean {
  const now = Math.floor(Date.now() / 1000)
  return db.prepare(
    'UPDATE pending_channel_requests SET status = ?, resolved_at = ? WHERE id = ? AND status = ?'
  ).run(status, now, id, 'pending').changes > 0
}

export function updateChannelRequestName(id: number, channelName: string): void {
  db.prepare('UPDATE pending_channel_requests SET channel_name = ? WHERE id = ?').run(channelName, id)
}

// --- Telegram History ---

export function saveTelegramMessage(
  chatId: string,
  messageId: string,
  direction: 'in' | 'out',
  text: string,
  userId?: string,
  ts?: number,
): void {
  const now = ts ?? Math.floor(Date.now() / 1000)
  db.prepare(
    `INSERT OR IGNORE INTO telegram_history (chat_id, message_id, user_id, direction, text, ts)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(chatId, messageId, userId ?? null, direction, text, now)
}

export interface TelegramHistoryRow {
  id: number
  chat_id: string
  message_id: string
  user_id: string | null
  direction: 'in' | 'out'
  text: string
  ts: number
}

export function getTelegramHistory(chatId: string, limit: number = 50): TelegramHistoryRow[] {
  return db.prepare(
    'SELECT * FROM telegram_history WHERE chat_id = ? ORDER BY ts DESC LIMIT ?'
  ).all(chatId, limit) as TelegramHistoryRow[]
}

// --- Idea Box ---

export interface IdeaBoxRow {
  id: string
  title: string
  description: string | null
  category: string
  status: 'new' | 'reviewed' | 'kanban' | 'rejected'
  source: string
  kanban_id: string | null
  impact: number | null
  effort: number | null
  created_at: number
  updated_at: number
}

export function listIdeas(opts?: { status?: string; category?: string }): IdeaBoxRow[] {
  let q = 'SELECT * FROM idea_box WHERE 1=1'
  const params: string[] = []
  if (opts?.status) { q += ' AND status = ?'; params.push(opts.status) }
  if (opts?.category) { q += ' AND category = ?'; params.push(opts.category) }
  q += ' ORDER BY created_at DESC'
  return db.prepare(q).all(...params) as IdeaBoxRow[]
}

export function createIdea(
  idea: Omit<IdeaBoxRow, 'created_at' | 'updated_at' | 'impact' | 'effort'> & { impact?: number | null; effort?: number | null },
): void {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    `INSERT INTO idea_box (id, title, description, category, status, source, kanban_id, impact, effort, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(idea.id, idea.title, idea.description ?? null, idea.category, idea.status, idea.source, idea.kanban_id ?? null, idea.impact ?? null, idea.effort ?? null, now, now)
}

export function updateIdea(id: string, patch: Partial<Pick<IdeaBoxRow, 'title' | 'description' | 'category' | 'status' | 'kanban_id' | 'impact' | 'effort'>>): boolean {
  const now = Math.floor(Date.now() / 1000)
  const sets: string[] = ['updated_at = ?']
  const params: unknown[] = [now]
  if (patch.title !== undefined) { sets.push('title = ?'); params.push(patch.title) }
  if (patch.description !== undefined) { sets.push('description = ?'); params.push(patch.description) }
  if (patch.category !== undefined) { sets.push('category = ?'); params.push(patch.category) }
  if (patch.status !== undefined) { sets.push('status = ?'); params.push(patch.status) }
  if (patch.kanban_id !== undefined) { sets.push('kanban_id = ?'); params.push(patch.kanban_id) }
  if (patch.impact !== undefined) { sets.push('impact = ?'); params.push(patch.impact) }
  if (patch.effort !== undefined) { sets.push('effort = ?'); params.push(patch.effort) }
  params.push(id)
  return db.prepare(`UPDATE idea_box SET ${sets.join(', ')} WHERE id = ?`).run(...params).changes > 0
}

export function deleteIdea(id: string): boolean {
  return db.prepare('DELETE FROM idea_box WHERE id = ?').run(id).changes > 0
}

export function listIdeaCategories(): string[] {
  return (db.prepare('SELECT DISTINCT category FROM idea_box ORDER BY category').all() as { category: string }[]).map(r => r.category)
}

// --- Tool Call Log ---

export function logToolCall(sessionId: string, toolName: string, inputSummary: string | null, success = true): void {
  const now = Math.floor(Date.now() / 1000)
  db.prepare('INSERT INTO tool_call_log (session_id, tool_name, input_summary, success, created_at) VALUES (?, ?, ?, ?, ?)').run(sessionId, toolName, inputSummary, success ? 1 : 0, now)
}

export interface ToolCallLogRow {
  id: number
  session_id: string
  tool_name: string
  input_summary: string | null
  success: number
  created_at: number
}

export interface WorkflowCandidate {
  session_id: string
  tool_calls: ToolCallLogRow[]
  start_ts: number
  end_ts: number
  duration_minutes: number
}

export function getRecentToolCalls(sinceSecs: number): ToolCallLogRow[] {
  const cutoff = Math.floor(Date.now() / 1000) - sinceSecs
  return db.prepare('SELECT * FROM tool_call_log WHERE created_at >= ? ORDER BY created_at ASC').all(cutoff) as ToolCallLogRow[]
}

export function analyzeWorkflowCandidates(sinceSecs = 3600, minToolCalls = 5, gapSecs = 300): WorkflowCandidate[] {
  const calls = getRecentToolCalls(sinceSecs)
  if (calls.length === 0) return []

  // Group by session_id, then split by time gaps > gapSecs
  const bySession: Map<string, ToolCallLogRow[]> = new Map()
  for (const c of calls) {
    if (!bySession.has(c.session_id)) bySession.set(c.session_id, [])
    bySession.get(c.session_id)!.push(c)
  }

  const candidates: WorkflowCandidate[] = []
  for (const [sessionId, sessionCalls] of bySession) {
    // Split into chunks by time gap
    const chunks: ToolCallLogRow[][] = []
    let current: ToolCallLogRow[] = [sessionCalls[0]]
    for (let i = 1; i < sessionCalls.length; i++) {
      if (sessionCalls[i].created_at - sessionCalls[i - 1].created_at > gapSecs) {
        chunks.push(current)
        current = []
      }
      current.push(sessionCalls[i])
    }
    chunks.push(current)

    for (const chunk of chunks) {
      if (chunk.length >= minToolCalls) {
        candidates.push({
          session_id: sessionId,
          tool_calls: chunk,
          start_ts: chunk[0].created_at,
          end_ts: chunk[chunk.length - 1].created_at,
          duration_minutes: Math.round((chunk[chunk.length - 1].created_at - chunk[0].created_at) / 60),
        })
      }
    }
  }

  return candidates
}

export function pruneToolCallLog(olderThanSecs = 86400): void {
  const cutoff = Math.floor(Date.now() / 1000) - olderThanSecs
  db.prepare('DELETE FROM tool_call_log WHERE created_at < ?').run(cutoff)
}

// ── Guard events (SEC-030) ───────────────────────────────────────────────────

export interface InsertGuardEventInput {
  created_at: number
  mechanism: string
  route: string
  verdict: string
  from_agent: string | null
  to_agent: string | null
  pattern_ids: string | null
  max_severity: string | null
  finding_count: number
  content_hash: string
  content_len: number
}

export interface GuardEventRow extends InsertGuardEventInput {
  id: number
}

export function insertGuardEvent(row: InsertGuardEventInput): void {
  db.prepare(
    `INSERT INTO guard_events
       (created_at, mechanism, route, verdict, from_agent, to_agent,
        pattern_ids, max_severity, finding_count, content_hash, content_len)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    row.created_at, row.mechanism, row.route, row.verdict,
    row.from_agent, row.to_agent, row.pattern_ids, row.max_severity,
    row.finding_count, row.content_hash, row.content_len,
  )
}

export const GUARD_EVENT_RETENTION_SECS = 180 * 24 * 60 * 60

export function deleteOldGuardEvents(nowSec: number, retentionSec = GUARD_EVENT_RETENTION_SECS): number {
  return db.prepare('DELETE FROM guard_events WHERE created_at < ?').run(nowSec - retentionSec).changes
}

// Default retention for token_usage rows (card a4d7b541). Without a prune the
// table accumulates every API call forever; 90 days covers all analytics
// windows while bounding growth. timestamp is epoch SECONDS.
export const TOKEN_USAGE_RETENTION_SEC = 90 * 24 * 60 * 60

export function pruneTokenUsage(nowSec: number, retentionSec: number = TOKEN_USAGE_RETENTION_SEC): number {
  return db.prepare('DELETE FROM token_usage WHERE timestamp < ?').run(nowSec - retentionSec).changes
}

export function getGuardEvents(limit = 100, sinceSec?: number): GuardEventRow[] {
  if (sinceSec !== undefined) {
    return db.prepare(
      'SELECT * FROM guard_events WHERE created_at >= ? ORDER BY created_at DESC, id DESC LIMIT ?'
    ).all(sinceSec, limit) as GuardEventRow[]
  }
  return db.prepare(
    'SELECT * FROM guard_events ORDER BY created_at DESC, id DESC LIMIT ?'
  ).all(limit) as GuardEventRow[]
}

export interface GuardEventSummary {
  mechanism: string
  verdict: string
  pattern_ids: string | null
  count: number
}

export interface GuardEventSenderSummary {
  from_agent: string | null
  count: number
}

// High-severity PASS summary: rows where the filter matched a high-sev pattern
// but let the write through (technique description in a lesson, SEC-053). These
// are persisted for audit but not surfaced in the daily report without this
// field -- "detective logging without active alerting is theater" (SEC-055/068).
interface HighSevPassSummary {
  count: number
  byPattern: Array<{ pattern_ids: string; count: number }>
}

export function getGuardEventSummary(days = 14): {
  byMechanismVerdict: GuardEventSummary[]
  byPattern: GuardEventSummary[]
  bySender: GuardEventSenderSummary[]
  highSevPass: HighSevPassSummary
} {
  const since = Math.floor(Date.now() / 1000) - days * 86400
  const byMechanismVerdict = db.prepare(
    `SELECT mechanism, verdict, NULL as pattern_ids, COUNT(*) as count
       FROM guard_events
       WHERE created_at >= ? AND from_agent IS NOT 'aidefence-probe'
       GROUP BY mechanism, verdict`
  ).all(since) as GuardEventSummary[]
  const byPattern = db.prepare(
    `SELECT mechanism, pattern_ids, NULL as verdict, COUNT(*) as count
       FROM guard_events
       WHERE verdict <> 'PASS' AND pattern_ids IS NOT NULL AND created_at >= ?
         AND from_agent IS NOT 'aidefence-probe'
       GROUP BY mechanism, pattern_ids ORDER BY count DESC`
  ).all(since) as GuardEventSummary[]
  // Spec section 8: per-sender block counts. from_agent only -- no to_agent pair
  // (peer pairs are a fingerprintable side channel, per DA-30).
  const bySender = db.prepare(
    `SELECT from_agent, COUNT(*) as count
       FROM guard_events WHERE verdict = 'BLOCK' AND created_at >= ?
       GROUP BY from_agent ORDER BY count DESC`
  ).all(since) as GuardEventSenderSummary[]
  // SEC-055/068: high-severity PASS events (technique descriptions in lesson content
  // that matched a high-sev pattern but were not blocked per SEC-053). Surfaced here
  // so the daily security summary can alert on unusual spikes.
  const highSevPassRows = db.prepare(
    `SELECT pattern_ids, COUNT(*) as count
       FROM guard_events
       WHERE verdict = 'PASS' AND max_severity = 'high' AND pattern_ids IS NOT NULL AND created_at >= ?
       GROUP BY pattern_ids ORDER BY count DESC`
  ).all(since) as Array<{ pattern_ids: string; count: number }>
  const highSevPassCount = highSevPassRows.reduce((sum, r) => sum + r.count, 0)
  const highSevPass: HighSevPassSummary = { count: highSevPassCount, byPattern: highSevPassRows }
  return { byMechanismVerdict, byPattern, bySender, highSevPass }
}

// ── Maintenance: VACUUM + incremental auto_vacuum (card 0d88fec1) ────────────

export interface VacuumResult {
  beforeBytes: number
  afterBytes: number
  durationMs: number
  autoVacuumMode: number
}

// Switches the DB to incremental auto_vacuum mode and runs a full VACUUM.
// VACUUM requires exclusive access and blocks the better-sqlite3 event loop
// for the duration -- run only in a low-traffic window or via the admin API.
// The one-time cost enables incremental_vacuum (PRAGMA incremental_vacuum)
// going forward, which is cheap and bounded. Safe to call repeatedly (idempotent).
export function runDbVacuum(): VacuumResult {
  const beforeBytes = !db.memory ? (() => { try { return statSync(db.name).size } catch { return 0 } })() : 0
  const t0 = Date.now()
  db.pragma('auto_vacuum = INCREMENTAL')
  db.exec('VACUUM')
  const durationMs = Date.now() - t0
  const afterBytes = !db.memory ? (() => { try { return statSync(db.name).size } catch { return 0 } })() : 0
  const autoVacuumMode = db.pragma('auto_vacuum', { simple: true }) as number
  return { beforeBytes, afterBytes, durationMs, autoVacuumMode }
}

// Reclaims up to maxPages free pages from the incremental auto_vacuum freelist.
// No-op when auto_vacuum != INCREMENTAL. Returns the number of pages reclaimed.
// Cheap and bounded -- safe to run on a regular interval.
export function runIncrementalVacuum(maxPages = 500): number {
  const before = (db.pragma('freelist_count', { simple: true }) as number) ?? 0
  if (before === 0) return 0
  db.pragma(`incremental_vacuum(${maxPages})`)
  const after = (db.pragma('freelist_count', { simple: true }) as number) ?? 0
  return Math.max(0, before - after)
}

// Returns the current noa.db main file size in bytes, or null for in-memory DBs.
export function getDbFileSizeBytes(): number | null {
  if (db.memory) return null
  try { return statSync(db.name).size } catch { return null }
}

