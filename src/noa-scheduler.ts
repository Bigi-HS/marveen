import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { CronExpressionParser } from 'cron-parser'
import { logger } from './logger.js'
import { MAIN_AGENT_ID, ALLOWED_CHAT_ID, PROJECT_ROOT } from './config.js'
import { getNoaDb } from './noa-db.js'
import { UNTRUSTED_PREAMBLE, wrapUntrusted } from './prompt-safety.js'
import { SCHEDULED_TASKS_DIR, parseSkillMdFrontmatter } from './web/scheduled-tasks-io.js'
import {
  agentSessionName,
  capturePane,
  isSessionReadyForPrompt,
  sendPromptToSession,
} from './web/agent-process.js'
import { detectPaneState } from './pane-state.js'
import { MAIN_CHANNELS_SESSION } from './web/main-agent.js'
import { toPendingRetryView, shouldRetryNow } from './pending-retries.js'
import { sendPendingRetryAlert } from './web/pending-retry-alert.js'
import { sweepStuckTasks } from './web/stuck-task-sentinel.js'
import { sweepSilentlyStalledTasks } from './web/paused-stale-active-sentinel.js'
import {
  IMMEDIATE_MISS_ALERT_THRESHOLD,
  IMMEDIATE_BUSY_ALERT_THRESHOLD,
  sendMissedFireAlert,
  clearMissedFireAlert,
  formatBusyWedgeAlert,
} from './web/missed-fire-alert.js'
import { resolveFromPath } from './platform.js'
import { isBudgetPauseMarkerActive, readBudgetPauseMarker } from './web/opus-burn-monitor.js'

// Lazy tmux path -- resolved on first use so module load never throws if tmux absent in test env
let _tmux: string | null = null
function getTmux(): string {
  if (!_tmux) _tmux = resolveFromPath('tmux')
  return _tmux
}

const TZ = 'Europe/Budapest'
export const MAX_SCHEDULED_TASK_PROMPT_LEN = 50_000
export const CRON_SHAPE_RX = /^(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)(?:\s+(\S+))?$/

// ---------------------------------------------------------------------------
// Error types (AC-1)
// ---------------------------------------------------------------------------

export class InvalidIdError extends Error {
  constructor(id: string) { super(`Invalid task id: "${id}"`); this.name = 'InvalidIdError' }
}
export class DuplicateTaskIdError extends Error {
  constructor(id: string) { super(`Task id already exists: "${id}"`); this.name = 'DuplicateTaskIdError' }
}
export class InvalidScheduleError extends Error {
  constructor(s: string) { super(`Invalid cron schedule: "${s}"`); this.name = 'InvalidScheduleError' }
}
export class PromptTooLongError extends Error {
  constructor(len: number) { super(`Prompt too long: ${len} chars (max ${MAX_SCHEDULED_TASK_PROMPT_LEN})`); this.name = 'PromptTooLongError' }
}
export class InvalidTypeError extends Error {
  constructor(t: unknown) { super(`Invalid task type: "${t}"`); this.name = 'InvalidTypeError' }
}
export class InvalidAgentError extends Error {
  constructor(agent?: unknown) {
    super(agent !== undefined
      ? `Invalid agent name: "${agent}" (only [a-z0-9-] allowed)`
      : 'Agent must be a non-empty string')
    this.name = 'InvalidAgentError'
  }
}
export class TaskNotFoundError extends Error {
  constructor(id: string) { super(`Task not found: "${id}"`); this.name = 'TaskNotFoundError' }
}

// ---------------------------------------------------------------------------
// ScheduledTask interface (id, not name; no enabled field; B-block cols present)
// ---------------------------------------------------------------------------

export interface ScheduledTask {
  id: string
  agent: string
  type: 'task' | 'heartbeat'
  description: string
  prompt: string
  schedule: string
  next_run: number
  last_run: number | null
  last_result: string | null
  status: 'active' | 'paused' | 'deleted'
  created_at: number
  skip_if_busy: number
  force_send: number
  direct_send: number
  layer2: number
  target_session: string | null
  card_id: string | null
  one_shot: number
}

// ---------------------------------------------------------------------------
// B-block columns (OQ-1): added as additive DDL at module init
// ---------------------------------------------------------------------------

const BBLOCK_COLUMNS = [
  `ALTER TABLE scheduled_tasks ADD COLUMN skip_if_busy  INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE scheduled_tasks ADD COLUMN force_send    INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE scheduled_tasks ADD COLUMN direct_send   INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE scheduled_tasks ADD COLUMN layer2        INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE scheduled_tasks ADD COLUMN target_session TEXT`,
  `ALTER TABLE scheduled_tasks ADD COLUMN card_id        TEXT`,
  `ALTER TABLE scheduled_tasks ADD COLUMN one_shot       INTEGER NOT NULL DEFAULT 0`,
]

export function applyBBlockColumns(db = getNoaDb()): void {
  for (const stmt of BBLOCK_COLUMNS) {
    try { db.exec(stmt) } catch { /* column already exists -- ok */ }
  }
}

// ---------------------------------------------------------------------------
// Cron helpers (AC-3): TZ option on EVERY parse call
// ---------------------------------------------------------------------------

// Resolve the next cron occurrence strictly after `fromMs`. The basis is
// parametrized (default: wall clock) so the sweep can roll a fired task forward
// from its scheduled slot rather than from "now": when a task fires inside the
// look-ahead window (next_run is still seconds in the future), a Date.now() basis
// re-resolves to the SAME slot and the task self-refires on the next tick (295c94f2).
export function computeNextRun(schedule: string, fromMs: number = Date.now()): number {
  const expr = CronExpressionParser.parse(schedule, { tz: TZ, currentDate: new Date(fromMs) })
  return Math.floor(expr.next().getTime() / 1000)
}

export function isValidCronShape(cron: unknown): cron is string {
  if (typeof cron !== 'string') return false
  const trimmed = cron.trim()
  if (!trimmed || trimmed.length > 100) return false
  if (!CRON_SHAPE_RX.test(trimmed)) return false
  try {
    CronExpressionParser.parse(trimmed, { tz: TZ }).next()
    return true
  } catch { return false }
}

export function cronMatchesNow(schedule: string, catchUpMs: number = 60000): boolean {
  try {
    const expr = CronExpressionParser.parse(schedule, { tz: TZ })
    const prev = expr.prev()
    return (Date.now() - prev.getTime()) < catchUpMs
  } catch { return false }
}

// ---------------------------------------------------------------------------
// Validators
// ---------------------------------------------------------------------------

const KEBAB_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/

function validateId(id: string): void {
  if (!KEBAB_RE.test(id)) throw new InvalidIdError(id)
}

function validateType(type: unknown): void {
  if (type !== 'task' && type !== 'heartbeat') throw new InvalidTypeError(type)
}

// Agent name charset: only [a-z0-9-] (kebab) to block tmux metacharacters (Chad #292).
const AGENT_RE = /^[a-z0-9][a-z0-9-]*$/
function validateAgent(agent: unknown): void {
  if (typeof agent !== 'string' || !agent.trim()) throw new InvalidAgentError()
  if (!AGENT_RE.test(agent)) throw new InvalidAgentError(agent)
}

function validatePromptLen(prompt: string): void {
  if (prompt.length > MAX_SCHEDULED_TASK_PROMPT_LEN) throw new PromptTooLongError(prompt.length)
}

function validateSchedule(schedule: unknown): void {
  if (!isValidCronShape(schedule)) throw new InvalidScheduleError(String(schedule))
}

// ---------------------------------------------------------------------------
// appendTaskRun (OQ-2: local fn, uses getNoaDb() -- no separate module)
// ---------------------------------------------------------------------------

function appendTaskRun(name: string, agent: string, db = getNoaDb()): void {
  const now = Math.floor(Date.now() / 1000)
  db.prepare('INSERT INTO task_runs (name, agent, ts) VALUES (?, ?, ?)').run(name, agent, now)
}

// ---------------------------------------------------------------------------
// pending_task_retries helpers (noa.db via getNoaDb)
// ---------------------------------------------------------------------------

type PendingRetryRow = {
  id: number
  task_name: string
  agent_name: string
  first_attempt: number
  last_attempt: number
  attempt_count: number
  last_reason: string | null
  // Set once when the operator has been escalated for this row; the NULL
  // guard on the UPDATE is what caps the escalation at one message per row.
  alert_sent_at: number | null
}

function insertPendingRetryIfNew(
  taskName: string, agentName: string, nowS: number, reason: string, db = getNoaDb()
): void {
  db.prepare(`
    INSERT OR IGNORE INTO pending_task_retries
      (task_name, agent_name, first_attempt, last_attempt, attempt_count, last_reason)
    VALUES (?, ?, ?, ?, 1, ?)
  `).run(taskName, agentName, nowS, nowS, reason)
}

function updatePendingRetry(
  taskName: string, agentName: string, nowS: number, reason: string, db = getNoaDb()
): boolean {
  const info = db.prepare(`
    UPDATE pending_task_retries
    SET last_attempt=?, attempt_count=attempt_count+1, last_reason=?
    WHERE task_name=? AND agent_name=?
  `).run(nowS, reason, taskName, agentName)
  return info.changes > 0
}

function listPendingRetries(db = getNoaDb()): PendingRetryRow[] {
  return db.prepare(
    'SELECT * FROM pending_task_retries ORDER BY first_attempt ASC'
  ).all() as PendingRetryRow[]
}

function deletePendingRetry(taskName: string, agentName: string, db = getNoaDb()): void {
  db.prepare(
    'DELETE FROM pending_task_retries WHERE task_name=? AND agent_name=?'
  ).run(taskName, agentName)
}

// Re-read a row after updatePendingRetry so the alert decision sees the
// CURRENT attempt_count and alert_sent_at rather than the pre-update snapshot
// the loop started from.
function getPendingRetry(
  taskName: string, agentName: string, db = getNoaDb()
): PendingRetryRow | undefined {
  return db.prepare(
    'SELECT * FROM pending_task_retries WHERE task_name=? AND agent_name=?'
  ).get(taskName, agentName) as PendingRetryRow | undefined
}

// Immediate missed-fire alert (card c7f289d8): fire the same-tick operator alert
// when a task is skipped because its agent's tmux session is gone ('missing'),
// but only once the consecutive-miss count (the pending_task_retries row's
// attempt_count) has reached the debounce threshold. Keyed off the pending row
// so a transient tmux restart (one missed tick) is absorbed. Dedup + recovery
// live in the missed-fire-alert module; this just decides WHEN to call it.
function maybeSendImmediateMissedFireAlert(
  taskId: string, agentName: string, nowS: number, db = getNoaDb()
): void {
  const fresh = getPendingRetry(taskId, agentName, db)
  if (!fresh || fresh.last_reason !== 'missing') return
  if (fresh.attempt_count < IMMEDIATE_MISS_ALERT_THRESHOLD) return
  sendMissedFireAlert(
    { taskId, agent: agentName, missedCount: fresh.attempt_count },
    nowS,
    db,
  )
}

// Immediate busy-wedge alert (card ea4d3d8f, follow-up B): fire the same-tick
// operator alert when a task is skipped because its agent is hung-but-tmux-ALIVE
// ('busy'), once the consecutive-busy count reaches the (larger) busy debounce
// threshold. SEPARATE, larger threshold than 'missing' because a 'busy' verdict
// is the normal state of an agent legitimately mid-work -- only a sustained run
// of still-busy ticks is a hang worth escalating. Reuses the same dedup/recovery
// machinery as the missing alert (same missed_fire_alerts stamp table, cleared
// on recovery), differing only in the message wording and log label. Strictly
// scoped to 'busy': 'parked' (an un-submitted composer send) is NOT a hang and
// must keep its retry-only behaviour.
function maybeSendImmediateBusyWedgeAlert(
  taskId: string, agentName: string, nowS: number, db = getNoaDb()
): void {
  const fresh = getPendingRetry(taskId, agentName, db)
  if (!fresh || fresh.last_reason !== 'busy') return
  if (fresh.attempt_count < IMMEDIATE_BUSY_ALERT_THRESHOLD) return
  sendMissedFireAlert(
    { taskId, agent: agentName, missedCount: fresh.attempt_count },
    nowS,
    db,
    undefined,
    { format: formatBusyWedgeAlert, logLabel: 'hung-but-alive agent' },
  )
}

// ---------------------------------------------------------------------------
// CRUD (AC-1, AC-2)
// ---------------------------------------------------------------------------

export interface CreateTaskParams {
  id: string
  agent: string
  type: 'task' | 'heartbeat'
  prompt: string
  schedule: string
  description?: string
  status?: 'active' | 'paused'
  oneShot?: boolean
}

export function createTask(params: CreateTaskParams, db = getNoaDb()): ScheduledTask {
  validateId(params.id)
  validateAgent(params.agent)
  validateType(params.type)
  validateSchedule(params.schedule)
  validatePromptLen(params.prompt)

  const existing = db.prepare('SELECT id FROM scheduled_tasks WHERE id = ?').get(params.id)
  if (existing) throw new DuplicateTaskIdError(params.id)

  const now = Math.floor(Date.now() / 1000)
  const nextRun = computeNextRun(params.schedule)
  const status = params.status ?? 'active'
  const description = params.description ?? ''
  const oneShot = params.oneShot === true ? 1 : 0

  db.prepare(`
    INSERT INTO scheduled_tasks (id, agent, type, description, prompt, schedule, next_run, status, created_at, one_shot)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(params.id, params.agent, params.type, description, params.prompt, params.schedule, nextRun, status, now, oneShot)

  return db.prepare('SELECT * FROM scheduled_tasks WHERE id = ?').get(params.id) as ScheduledTask
}

export interface UpdateTaskPatch {
  description?: string
  prompt?: string
  schedule?: string
  agent?: string
  type?: 'task' | 'heartbeat'
  status?: 'active' | 'paused'
  skipIfBusy?: boolean
  forceSend?: boolean
  oneShot?: boolean
}

export function updateTask(id: string, patch: UpdateTaskPatch, db = getNoaDb()): ScheduledTask {
  const existing = db.prepare(
    `SELECT * FROM scheduled_tasks WHERE id = ? AND status != 'deleted'`
  ).get(id) as ScheduledTask | undefined
  if (!existing) throw new TaskNotFoundError(id)

  if (patch.agent !== undefined) validateAgent(patch.agent)
  if (patch.type !== undefined) validateType(patch.type)
  if (patch.schedule !== undefined) validateSchedule(patch.schedule)
  if (patch.prompt !== undefined) validatePromptLen(patch.prompt)

  const sets: string[] = []
  const values: unknown[] = []

  if (patch.description !== undefined) { sets.push('description=?'); values.push(patch.description) }
  if (patch.prompt !== undefined) { sets.push('prompt=?'); values.push(patch.prompt) }
  if (patch.schedule !== undefined) {
    const nextRun = computeNextRun(patch.schedule)
    sets.push('schedule=?', 'next_run=?')
    values.push(patch.schedule, nextRun)
  }
  if (patch.agent !== undefined) { sets.push('agent=?'); values.push(patch.agent) }
  if (patch.type !== undefined) { sets.push('type=?'); values.push(patch.type) }
  if (patch.status !== undefined) { sets.push('status=?'); values.push(patch.status) }
  if (patch.skipIfBusy !== undefined) { sets.push('skip_if_busy=?'); values.push(patch.skipIfBusy ? 1 : 0) }
  if (patch.forceSend !== undefined) { sets.push('force_send=?'); values.push(patch.forceSend ? 1 : 0) }
  if (patch.oneShot !== undefined) { sets.push('one_shot=?'); values.push(patch.oneShot ? 1 : 0) }

  if (sets.length > 0) {
    values.push(id)
    db.prepare(`UPDATE scheduled_tasks SET ${sets.join(', ')} WHERE id=?`).run(...values)
  }

  return db.prepare('SELECT * FROM scheduled_tasks WHERE id = ?').get(id) as ScheduledTask
}

export function deleteTask(id: string, db = getNoaDb()): ScheduledTask {
  const existing = db.prepare('SELECT * FROM scheduled_tasks WHERE id = ?').get(id) as ScheduledTask | undefined
  if (!existing) throw new TaskNotFoundError(id)
  db.prepare(`UPDATE scheduled_tasks SET status='deleted' WHERE id=?`).run(id)
  return db.prepare('SELECT * FROM scheduled_tasks WHERE id = ?').get(id) as ScheduledTask
}

// Idempotent UPSERT: INSERT if new, UPDATE (revive) if exists (any status incl. deleted).
// Called by /api/schedules CRUD to keep noa.db in sync with the file-store during dual-write.
export function syncTaskToNoa(params: CreateTaskParams, db = getNoaDb()): ScheduledTask {
  validateId(params.id)
  validateAgent(params.agent)
  validateType(params.type)
  validateSchedule(params.schedule)
  validatePromptLen(params.prompt)

  const existing = db.prepare('SELECT id FROM scheduled_tasks WHERE id = ?').get(params.id)
  const now = Math.floor(Date.now() / 1000)
  const nextRun = computeNextRun(params.schedule)
  const status = params.status ?? 'active'
  const description = params.description ?? ''
  const oneShot = params.oneShot === true ? 1 : 0

  if (!existing) {
    db.prepare(`
      INSERT INTO scheduled_tasks (id, agent, type, description, prompt, schedule, next_run, status, created_at, one_shot)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(params.id, params.agent, params.type, description, params.prompt, params.schedule, nextRun, status, now, oneShot)
  } else {
    db.prepare(`
      UPDATE scheduled_tasks
      SET agent = ?, type = ?, description = ?, prompt = ?, schedule = ?, status = ?, next_run = ?, one_shot = ?
      WHERE id = ?
    `).run(params.agent, params.type, description, params.prompt, params.schedule, status, nextRun, oneShot, params.id)
  }

  return db.prepare('SELECT * FROM scheduled_tasks WHERE id = ?').get(params.id) as ScheduledTask
}

// Soft-delete from noa.db. No-op if the id does not exist (tolerates file-only legacy tasks).
export function removeTaskFromNoa(id: string, db = getNoaDb()): void {
  const existing = db.prepare('SELECT id FROM scheduled_tasks WHERE id = ?').get(id)
  if (!existing) return
  db.prepare(`UPDATE scheduled_tasks SET status = 'deleted' WHERE id = ?`).run(id)
}

// Roll a just-fired task forward to its next cron slot. The next_run basis is the
// fired slot (max of now and the task's own next_run), NOT "now": a look-ahead fire
// is still before its cron minute and a now-basis would re-pick the same slot
// (295c94f2). Single source for all three fire paths -- the inject-trigger record
// and both sweep loops -- so their roll-forward can never drift apart.
function rollForwardFired(
  task: ScheduledTask,
  nowMs: number,
  nowS: number,
  db: ReturnType<typeof getNoaDb>,
): void {
  const basisMs = Math.max(nowMs, task.next_run * 1000)
  db.prepare(
    `UPDATE scheduled_tasks SET last_run=?, last_result='fired', next_run=? WHERE id=?`
  ).run(nowS, computeNextRun(task.schedule, basisMs), task.id)
}

// Auto-disable a one-shot task after a successful fire. Sets status='paused' and
// records the fire timestamp/result. Does NOT advance next_run (the task will
// never be evaluated again once paused; the existing sweep query WHERE status='active'
// excludes it with zero new predicates). The row is kept for audit visibility and
// can be re-enabled by an operator. NOTE: 'unknown'/'unconfirmed' fires are NOT
// auto-disabled here (we cannot prove the task ran); only a confirmed 'fired' result
// triggers expiry (AC4 -- non-fire outcomes leave the task active for retry).
function expireOneShotFired(
  task: ScheduledTask,
  nowS: number,
  db: ReturnType<typeof getNoaDb>,
): void {
  db.prepare(
    `UPDATE scheduled_tasks SET last_run=?, last_result='fired', status='paused' WHERE id=?`
  ).run(nowS, task.id)
}

// Roll next_run forward after an unconfirmable (unknown) send on an effect-bearing
// task. Marks last_result='unconfirmed' so callers can distinguish "we know it ran"
// from "we cannot tell" -- the operator alert must accompany this call.
function rollForwardUnknown(
  task: ScheduledTask,
  nowMs: number,
  nowS: number,
  db: ReturnType<typeof getNoaDb>,
): void {
  const basisMs = Math.max(nowMs, task.next_run * 1000)
  db.prepare(
    `UPDATE scheduled_tasks SET last_run=?, last_result='unconfirmed', next_run=? WHERE id=?`
  ).run(nowS, computeNextRun(task.schedule, basisMs), task.id)
}

// Record a successful trigger-mode fire from an external caller (e.g. n8n cron).
// Uses exactly the same last_run/next_run roll-forward as the native sweep tick so
// the native runner's query (last_run < next_run) treats this as "already fired"
// and skips the task on its next poll -- making the native runner a true fallback
// rather than a duplicate trigger.
//
// Call ONLY when the inject actually reached the session (status 'fired' or 'busy').
// Do NOT call on 'offline' / inject error -- the native must fire as fallback then.
export function recordTriggerFire(task: ScheduledTask, db = getNoaDb()): void {
  const nowMs = Date.now()
  const nowS = Math.floor(nowMs / 1000)
  rollForwardFired(task, nowMs, nowS, db)
}

export function getTask(id: string, db = getNoaDb()): ScheduledTask | null {
  return (db.prepare(
    'SELECT * FROM scheduled_tasks WHERE id = ?'
  ).get(id) as ScheduledTask | undefined) ?? null
}

export function listTasks(filter?: { status?: 'active' | 'paused' }, db = getNoaDb()): ScheduledTask[] {
  if (filter?.status) {
    return db.prepare(
      `SELECT * FROM scheduled_tasks WHERE status = ? ORDER BY created_at DESC`
    ).all(filter.status) as ScheduledTask[]
  }
  return db.prepare(
    `SELECT * FROM scheduled_tasks WHERE status != 'deleted' ORDER BY created_at DESC`
  ).all() as ScheduledTask[]
}

// ---------------------------------------------------------------------------
// Prompt builder (AC-5): verbatim from schedule-runner.ts; task.name -> task.id
// ---------------------------------------------------------------------------

export function buildScheduledTaskPrompt(task: ScheduledTask, agentName: string): string {
  let prefix: string
  if (task.type === 'heartbeat') {
    if (agentName === 'heartbeat') {
      prefix = `[Heartbeat: ${task.id}] `
    } else {
      // /tmp/keepalive-<agent>.log is per-agent (card 2c5d6896 F2: the old
      // shared /tmp/marveen-keepalive.log was contaminated by every agent's
      // heartbeat, making marveen-only outages invisible to the detector).
      prefix = `[Heartbeat: ${task.id}] *** KOTELEZO ELSO TEENDO MIELOTT BARMIT IRSZ: hivj meg pontosan EGY local-only tool-t (peldaul Bash 'echo keepalive >> /tmp/keepalive-${agentName}.log' VAGY Read tool egy meglevo fajlra mint ${join(PROJECT_ROOT, 'HEARTBEAT.md')}). NE Telegram-tool-t -- az zajt eredmenyezne. Ezt a Telegram-bun MCP-stdio-pipe keep-alive-ehez kell, ha kihagyod, a Telegram-conn 30 percen belul disconnect-el. *** Aztan: ez egy csendes ellenorzes. CSAK AKKOR irj Telegramon (chat_id: ${ALLOWED_CHAT_ID}), ha tenyleg fontos/surgos dolgot talalsz. Ha minden rendben, NE kuldj Telegram uzenetet -- a kotelezo no-op tool-call mar megfelelo aktivitas. Egy rovid 'csendes heartbeat' sor a transzkriptbe + a tool-call elég. `
    }
  } else {
    prefix = `[Utemezett feladat: ${task.id}] Az eredmenyt kuldd el Telegramon (chat_id: ${ALLOWED_CHAT_ID}, reply tool). `
  }
  return (
    UNTRUSTED_PREAMBLE + '\n' +
    prefix.trimEnd() + '\n\n' +
    wrapUntrusted(`scheduled-task:${task.id}`, task.prompt)
  )
}

// ---------------------------------------------------------------------------
// attemptFireTask (AC-11)
// ---------------------------------------------------------------------------

// 'parked' is a send that was typed into the composer but never submitted
// (card CORE/57cf5022). It is deliberately distinct from 'error': the send
// mechanically succeeded, so the old code counted it as a fire, rolled
// next_run forward and wrote a task_runs row for a run that never happened.
// It is treated like 'busy' by the sweep -- retry, do not advance.
// 'unknown' = pane unreadable after re-probe; effect-bearing tasks are rolled
// forward with last_result='unconfirmed' and the operator is alerted. Heartbeat
// tasks return 'parked' instead (idempotent -- safe to retry).
type FireResult = 'fired' | 'busy' | 'missing' | 'error' | 'parked' | 'unknown' | 'budget-paused'

// Budget-pause escalation dedup (card 85b54ebc / OPS-257).
// A budget-paused agent re-trips the skip on EVERY sweep tick for the whole pause
// week -- without a guard that is one WARN per tick, so the real signal drowns and
// ops silences it. Key the escalation on the pause-window identity (agent +
// weekStartMs, immutable per pause episode) so it fires exactly ONCE per window.
// This is the tail-scope: the escalation window IS the pause episode. The set is
// process-scoped on purpose -- a scheduler restart re-escalates once per still-paused
// agent, which is desirable (it re-surfaces an unresolved pause after a redeploy).
// Extends the 3e5c2914 "never silent on the scheduler path" rule to the pause branch,
// which was the one remaining silent skip (3 nightly DREAM runs lost unnoticed).
const budgetPauseEscalated = new Set<string>()

// Test seam: reset the process-scoped escalation dedup between cases.
export function __resetBudgetPauseEscalationDedup(): void {
  budgetPauseEscalated.clear()
}

// Snapshot the live tmux session names once. Resolved at the top of a sweep tick
// and shared across every attemptFireTask call so we spawn `tmux list-sessions`
// once per tick instead of once per due task. A session that dies mid-tick still
// degrades gracefully: the subsequent isSessionReadyForPrompt (live capture-pane)
// returns false -> 'busy' -> retry next tick.
function listTmuxSessions(): Set<string> {
  try {
    const out = execFileSync(
      getTmux(), ['list-sessions', '-F', '#{session_name}'],
      { timeout: 3000, encoding: 'utf-8' }
    )
    return new Set(out.split('\n').map(s => s.trim()).filter(Boolean))
  } catch {
    return new Set() // no tmux or no sessions
  }
}

function attemptFireTask(
  task: ScheduledTask,
  agentName: string,
  sessions: Set<string>,
  db = getNoaDb(),
): FireResult {
  const isMainAgent = agentName === MAIN_AGENT_ID
  // target_session is a B-block column: stored during migration but inert in A4 sweep.
  const session = isMainAgent ? MAIN_CHANNELS_SESSION : agentSessionName(agentName)

  if (!sessions.has(session)) {
    logger.warn({ task: task.id, agent: agentName, session }, 'scheduler: target session not running, skipping')
    return 'missing'
  }

  if (!isSessionReadyForPrompt(session)) {
    logger.warn({ task: task.id, agent: agentName, session }, 'scheduler: target session busy, will retry')
    return 'busy'
  }

  // Budget-pause gate (card cfcdc941): skip proactive/scheduled tasks when the
  // weekly Opus budget marker is active. Boss-DM / reactive replies are not
  // affected -- those arrive through the Telegram channel, not the scheduler.
  if (isBudgetPauseMarkerActive(agentName, Date.now())) {
    logger.info({ task: task.id, agent: agentName }, 'scheduler: agent budget-paused, skipping task')
    return 'budget-paused'
  }

  try {
    const fullPrompt = buildScheduledTaskPrompt(task, agentName)
    const verdict = sendPromptToSession(session, fullPrompt)

    // A parked prompt is a MEASURED non-delivery: the text reached the
    // composer but no turn started. Claiming a fire here is what froze
    // eleven tasks for up to 78 hours -- next_run rolled forward on a run
    // that never happened, and the residue left in the composer made every
    // later task to this agent read as busy. 'unknown' keeps the old
    // behaviour on purpose: we cannot prove non-delivery, and re-running a
    // task that did land is the worse error.
    if (verdict === 'parked') {
      logger.warn(
        { task: task.id, agent: agentName, session },
        'scheduler: prompt parked in composer (never submitted), residue cleared -- not counted as fired',
      )
      return 'parked'
    }

    if (verdict === 'unknown') {
      // pane unreadable after sendPromptToSession's own retry loop.
      // Step 1: re-probe once with a fresh capture -- most 'unknown' is transient
      // redraw and resolves to 'idle' or 'typing' within a second.
      const reprobePanText = capturePane(session)
      const reprobeState = reprobePanText != null ? detectPaneState(reprobePanText) : 'unknown'

      if (reprobeState === 'idle') {
        // Prompt likely landed -- fall through to appendTaskRun (treat as submitted).
        logger.info({ task: task.id, agent: agentName, session },
          'scheduler: unknown resolved to idle on re-probe -- treating as submitted')
      } else if (reprobeState === 'typing') {
        // Text is still staged in the composer -- same as 'parked'.
        logger.warn({ task: task.id, agent: agentName, session },
          'scheduler: unknown resolved to typing on re-probe -- treating as parked')
        return 'parked'
      } else {
        // Still unknown after re-probe. Gate on idempotency:
        //   heartbeat: defer (safe to retry -- re-injection is a no-op)
        //   effect-bearing task: return 'unknown' so the sweep escalates the
        //     operator rather than silently marking delivered or risking double-send.
        if (task.type === 'heartbeat') {
          logger.warn({ task: task.id, agent: agentName, session },
            'scheduler: unknown unresolved for heartbeat -- deferring (safe to retry)')
          return 'parked'
        }
        logger.warn({ task: task.id, agent: agentName, session },
          'scheduler: unknown unresolved for effect-bearing task -- escalating operator')
        return 'unknown'
      }
    }

    appendTaskRun(task.id, agentName, db)
    logger.info({ task: task.id, agent: agentName, session, verdict }, 'scheduler: task fired')

    // Post-send resubmit: verbatim from schedule-runner.ts (AC-5)
    const marker = task.type === 'heartbeat'
      ? `[Heartbeat: ${task.id}]`
      : `[Utemezett feladat: ${task.id}]`
    const resubmit = (attempt: number) => {
      try {
        const pane = execFileSync(
          getTmux(), ['capture-pane', '-t', `=${session}:`, '-p'],
          { timeout: 3000, encoding: 'utf-8' }
        )
        const stuck = /❯\s+\S/.test(pane) && pane.includes(marker)
        if (!stuck) return
        if (attempt >= 5) {
          logger.warn({ task: task.id, session }, 'scheduler: prompt stuck after 5 Enter retries -- giving up')
          return
        }
        execFileSync(getTmux(), ['send-keys', '-t', `=${session}:`, 'Enter'], { timeout: 3000 })
        setTimeout(() => resubmit(attempt + 1), 3000)
      } catch (err) {
        logger.warn({ err, task: task.id }, 'scheduler: post-send resubmit failed')
      }
    }
    setTimeout(() => resubmit(0), 2000)
    return 'fired'
  } catch (err) {
    logger.warn({ err, task: task.id }, 'scheduler: failed to fire task')
    return 'error'
  }
}

// ---------------------------------------------------------------------------
// File-to-DB migration (AC-7)
// ---------------------------------------------------------------------------

function readFileSafe(path: string): string {
  try { return readFileSync(path, 'utf-8') } catch { return '' }
}

export function migrateFileBasedTasks(db = getNoaDb(), tasksDir = SCHEDULED_TASKS_DIR): void {
  const sentinel = db.prepare(
    `SELECT id FROM scheduled_tasks WHERE id = ?`
  ).get('__file_migration_done')
  if (sentinel) return

  let imported = 0

  if (existsSync(tasksDir)) {
    let dirs: string[] = []
    try {
      dirs = readdirSync(tasksDir).filter(f => {
        try { return statSync(join(tasksDir, f)).isDirectory() } catch { return false }
      })
    } catch (err) {
      logger.warn({ err }, 'scheduler: error reading scheduled-tasks dir during migration')
    }

    for (const d of dirs) {
      try {
        // Read directly from tasksDir (not the global SCHEDULED_TASKS_DIR)
        const taskDir = join(tasksDir, d)
        const skillPath = join(taskDir, 'SKILL.md')
        const configPath = join(taskDir, 'task-config.json')
        if (!existsSync(skillPath)) continue

        const skillContent = readFileSafe(skillPath)
        const { name, description, body } = parseSkillMdFrontmatter(skillContent)
        const taskId = name || d

        let config: {
          schedule?: string; agent?: string; enabled?: boolean; createdAt?: number
          type?: string; skipIfBusy?: boolean; forceSend?: boolean; targetSession?: string
          directSend?: boolean; cardId?: string; layer2?: boolean; oneShot?: boolean
        } = {}
        try { config = JSON.parse(readFileSafe(configPath)) } catch { /* use defaults */ }

        const schedule = config.schedule || '0 9 * * *'
        const task = {
          name: taskId,
          description: description || '',
          prompt: body,
          schedule,
          agent: config.agent || MAIN_AGENT_ID,
          enabled: config.enabled !== false,
          createdAt: config.createdAt || 0,
          type: (config.type as 'task' | 'heartbeat') || 'task',
          skipIfBusy: config.skipIfBusy === true,
          forceSend: config.forceSend === true,
          directSend: config.directSend === true,
          layer2: config.layer2 === true,
          targetSession: config.targetSession,
          cardId: config.cardId,
          oneShot: config.oneShot === true,
        }

        if (!isValidCronShape(task.schedule)) {
          logger.warn({ task: task.name }, 'scheduler: skipping file task with invalid cron during migration')
          continue
        }

        const status = task.enabled ? 'active' : 'paused'
        const nextRun = computeNextRun(task.schedule)
        const createdAt = task.createdAt || Math.floor(Date.now() / 1000)

        const info = db.prepare(`
          INSERT OR IGNORE INTO scheduled_tasks
            (id, agent, type, description, prompt, schedule, next_run, status, created_at,
             skip_if_busy, force_send, direct_send, layer2, target_session, card_id, one_shot)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          task.name,
          task.agent,
          task.type,
          task.description,
          task.prompt,
          task.schedule,
          nextRun,
          status,
          createdAt,
          task.skipIfBusy ? 1 : 0,
          task.forceSend ? 1 : 0,
          task.directSend ? 1 : 0,
          task.layer2 ? 1 : 0,
          task.targetSession ?? null,
          task.cardId ?? null,
          task.oneShot ? 1 : 0,
        )
        if (info.changes > 0) imported++
      } catch (err) {
        logger.warn({ err, dir: d }, 'scheduler: failed to import file task during migration')
      }
    }
  }

  // Sentinel via raw SQL -- id '__file_migration_done' contains underscores, bypasses kebab validator
  const nowTs = Math.floor(Date.now() / 1000)
  db.exec(
    `INSERT OR IGNORE INTO scheduled_tasks (id, agent, type, description, prompt, schedule, next_run, status, created_at)` +
    ` VALUES ('__file_migration_done', '', 'task', 'migration sentinel', '', '0 0 1 1 *', 9999999999, 'deleted', ${nowTs})`
  )

  logger.info(`scheduler: file migration complete, ${imported} tasks imported`)
}

// ---------------------------------------------------------------------------
// Sweep tick (exported for testability)
// ---------------------------------------------------------------------------

export function runSweepTick(catchUpMs: number, db = getNoaDb(), nowMsOverride?: number): void {
  const nowMs = nowMsOverride ?? Date.now()
  const nowS = Math.floor(nowMs / 1000)
  const catchUpS = Math.floor(catchUpMs / 1000)

  // Resolve the live tmux session set once for the whole tick (see listTmuxSessions).
  const sessions = listTmuxSessions()

  // Step 1: retry pending rows
  const pendingRows = listPendingRetries(db)
  const pendingKeys = new Set<string>()

  for (const row of pendingRows) {
    const taskDef = getTask(row.task_name, db)
    if (!taskDef || taskDef.status === 'deleted' || taskDef.status !== 'active') {
      deletePendingRetry(row.task_name, row.agent_name, db)
      continue
    }

    const key = `${row.task_name}@${row.agent_name}`
    pendingKeys.add(key)

    // Skip rows whose backoff window has not elapsed yet (card c87b198a).
    // The key is registered above so the cron sweep does not double-fire it.
    if (!shouldRetryNow(row.last_attempt, row.attempt_count, nowS)) continue

    const result = attemptFireTask(taskDef, row.agent_name, sessions, db)
    if (result === 'fired') {
      if (taskDef.one_shot) {
        expireOneShotFired(taskDef, nowS, db)
      } else {
        rollForwardFired(taskDef, nowMs, nowS, db)
      }
      deletePendingRetry(row.task_name, row.agent_name, db)
      // Recovery: the task fired again, so close any open immediate missed-fire
      // episode -- a later wedge should alert afresh (card c7f289d8).
      clearMissedFireAlert(db, row.task_name)
    } else {
      // 'missing' falls through here too (card 8af09fa0). It used to DELETE the
      // row -- which is exactly how a task for a wedged/absent agent went silent:
      // the retry was abandoned and only the 3h stuck-sentinel remained. Keeping
      // the row means the task stays tracked, keeps retrying (so it recovers the
      // instant the session returns), and escalates on the 1h/6h/24h schedule.
      // A genuinely gone task is not stranded: the top-of-loop guard drops the
      // row as soon as the task is paused or deleted.
      updatePendingRetry(row.task_name, row.agent_name, nowS, result, db)
      // Escalate a row that has been stuck past the threshold. Restored here
      // because the A4 migration dropped it (see pending-retry-alert.ts): a
      // task that never fires is only a silent outage until somebody is told.
      // Re-alerts on an escalating schedule (1h/6h/24h) so chronic wedges
      // stay visible without flooding the operator (card c87b198a).
      const fresh = getPendingRetry(row.task_name, row.agent_name, db)
      if (fresh) {
        const view = toPendingRetryView(fresh, nowS)
        if (view.alertDue) sendPendingRetryAlert(view, nowS, db)
      }
      // Immediate same-tick alert for a wedged/dead-session agent (card
      // c7f289d8). Fires once the consecutive-miss debounce threshold is met,
      // long before the 1h pending-retry / 3h stuck backstops above.
      if (result === 'missing') {
        maybeSendImmediateMissedFireAlert(row.task_name, row.agent_name, nowS, db)
      } else if (result === 'busy') {
        // Immediate same-tick alert for a hung-but-tmux-ALIVE agent (card
        // ea4d3d8f). SEPARATE larger debounce than 'missing' so a legitimately
        // busy agent is not flagged. 'parked' is intentionally excluded here.
        maybeSendImmediateBusyWedgeAlert(row.task_name, row.agent_name, nowS, db)
      }
    }
  }

  // Step 2: cron sweep
  const windowEnd = nowS + catchUpS
  const dueTasks = db.prepare(`
    SELECT * FROM scheduled_tasks
    WHERE status='active' AND next_run <= ?
      AND (last_run IS NULL OR last_run < next_run)
    ORDER BY next_run ASC
  `).all(windowEnd) as ScheduledTask[]

  for (const task of dueTasks) {
    const agentName = task.agent || MAIN_AGENT_ID
    const key = `${task.id}@${agentName}`
    if (pendingKeys.has(key)) continue

    const result = attemptFireTask(task, agentName, sessions, db)

    if (result === 'fired') {
      if (task.one_shot) {
        expireOneShotFired(task, nowS, db)
      } else {
        rollForwardFired(task, nowMs, nowS, db)
      }
    } else if (result === 'budget-paused') {
      // Roll next_run forward so the task is not perpetually due during the
      // pause week. It re-fires at its regular cadence after the marker expires
      // (weekly rollover). last_result records the reason for visibility.
      rollForwardFired(task, nowMs, nowS, db)
      db.prepare(`UPDATE scheduled_tasks SET last_result = 'budget-paused' WHERE id = ?`).run(task.id)
      // Escalate the FIRST skip of each pause window. The skip itself is correct, but
      // leaving it silent is exactly how 3 nightly DREAM runs were lost unnoticed
      // (card 85b54ebc / OPS-257). Dedup on the pause window (agent + weekStartMs) so
      // the sweep emits ONE operator WARN per window instead of one per tick.
      const marker = readBudgetPauseMarker(agentName, nowMs)
      const windowKey = `${agentName}:${marker?.weekStartMs ?? 'unknown'}`
      if (!budgetPauseEscalated.has(windowKey)) {
        budgetPauseEscalated.add(windowKey)
        logger.warn(
          {
            task: task.id,
            agent: agentName,
            weekStartMs: marker?.weekStartMs ?? null,
            pauseExpiresAt: marker?.expiresAt ?? null,
          },
          'scheduler: agent budget-paused, task skipped for the pause window -- operator escalation, next_run rolled forward',
        )
      }
    } else if (result === 'busy' || result === 'parked') {
      // Same handling, distinct reason: 'parked' names a send that was
      // written but never submitted, so the retry queue records WHY the
      // slot was missed instead of blaming a busy peer.
      insertPendingRetryIfNew(task.id, agentName, nowS, result, db)
      // Immediate same-tick busy-wedge alert (card ea4d3d8f). ONLY for a genuine
      // 'busy' (hung-but-tmux-ALIVE) verdict, never for 'parked' (an un-submitted
      // composer send is not a hang). With the default busy threshold of 4 this
      // first insert (attempt_count=1) does NOT alert; escalation happens from
      // Step 1 once the consecutive-busy count reaches the threshold.
      if (result === 'busy') {
        maybeSendImmediateBusyWedgeAlert(task.id, agentName, nowS, db)
      }
    } else if (result === 'unknown') {
      // Pane was unreadable after re-probe and the task is effect-bearing (not
      // heartbeat -- those return 'parked'). We cannot safely retry (double-send
      // risk) and we cannot prove it fired. Roll next_run forward with
      // last_result='unconfirmed' so the task is not perpetually stuck, and
      // escalate the operator immediately so the slot is not silently lost.
      // "SOHA silent-delivered a scheduler úton" -- card 3e5c2914.
      rollForwardUnknown(task, nowMs, nowS, db)
      logger.warn(
        { task: task.id, agent: agentName },
        'scheduler: send unconfirmed (pane unreadable after re-probe) -- operator escalation, next_run rolled forward',
      )
    } else if (result === 'missing') {
      // Card 8af09fa0: a missing session (wedged / stopped agent) used to leave
      // NO durable trace -- next_run frozen, no retry row -- so the fire was
      // silently lost until the 3h stuck-sentinel. Enqueue a retry row (reason
      // 'missing') so the miss is visible in the pending queue, recovers
      // automatically when the session returns (Step 1 re-fires it), and
      // escalates via the 1h pending-retry alert instead of staying silent.
      insertPendingRetryIfNew(task.id, agentName, nowS, 'missing', db)
      logger.warn({ task: task.id, agent: agentName }, 'scheduler: session missing, enqueued missing-retry (card 8af09fa0)')
      // Immediate same-tick alert (card c7f289d8). With the default debounce
      // threshold of 2 this first-miss insert (attempt_count=1) does NOT alert;
      // the escalation happens from Step 1 on the next still-missing tick. A
      // threshold of 1 would alert here.
      maybeSendImmediateMissedFireAlert(task.id, agentName, nowS, db)
    } else if (result === 'error') {
      logger.warn({ task: task.id, agent: agentName }, 'scheduler: fire error, will retry on next cron match')
    }
  }

  // Step 3: backstop. Steps 1 and 2 above are the only places `next_run` ever
  // moves, and they move it on exactly one verdict ('fired'). Every other
  // outcome leaves an active task pointing at a slot that has already passed,
  // and two of them ('missing', 'error') do not even leave a retry row behind
  // to be escalated. This step watches for that OUTCOME regardless of cause.
  //
  // Runs LAST and unconditionally: anything that fired this tick has already
  // rolled forward, so the sentinel never sees a task mid-flight, and a tick
  // with nothing due -- which is exactly what the 08-05 incident looked like
  // from in here -- still gets checked.
  //
  // Wrapped because it is a monitor: a watcher that can abort the sweep it
  // watches is worse than no watcher.
  try {
    sweepStuckTasks(nowS, db)
  } catch (err) {
    logger.warn({ err }, 'scheduler: stuck-task sentinel failed, sweep continues')
  }

  // Step 3b: paused/stale-active sentinel (card d24e5452). The stuck sentinel
  // above only watches ACTIVE tasks whose next_run drifted; it is blind to a
  // forgotten status='paused' recurring task (whose next_run is frozen on
  // purpose, so it is explicitly ignored there) and to an active task whose
  // last_run has fallen far behind its cadence while next_run still looks
  // healthy. This sentinel watches those two silent-stall outcomes. Same
  // wrap-and-continue discipline: a monitor must never abort the sweep it
  // watches.
  try {
    sweepSilentlyStalledTasks(nowS, db)
  } catch (err) {
    logger.warn({ err }, 'scheduler: paused/stale-active sentinel failed, sweep continues')
  }
}

// ---------------------------------------------------------------------------
// Sweep runner (AC-4)
// ---------------------------------------------------------------------------

export function startScheduleRunner(): NodeJS.Timeout {
  applyBBlockColumns()
  migrateFileBasedTasks()

  let firstTick = true

  const runCheck = () => {
    const catchUpMs = firstTick ? 30 * 60 * 1000 : 60 * 1000
    if (firstTick) firstTick = false
    try {
      runSweepTick(catchUpMs)
    } catch (err) {
      logger.warn({ err }, 'scheduler: unhandled error in sweep tick')
    }
  }

  setTimeout(runCheck, 5000)
  return setInterval(runCheck, 60000)
}
