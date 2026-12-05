// Sentinel: a RECURRING scheduled task that is "expected to run" but silently
// is not. Two distinct silent-stall shapes, one episode table, one alert path.
//
// Why this is a third layer on top of the stuck-next_run sentinel:
//
// stuck-task-sentinel.ts watches ACTIVE tasks whose `next_run` drifted into the
// past -- the scheduler tried to fire and the slot never advanced. It is blind
// to two other ways a task goes quiet without ever producing a stale next_run:
//
//   1. status='paused'. A paused task is skipped by the whole sweep (Step 2's
//      WHERE status='active'), so its next_run never moves and the stuck
//      sentinel explicitly ignores it ("paused -> frozen on purpose"). But a
//      task someone paused and forgot about -- or that a migration/boot path
//      flipped to paused -- is a silent outage: it was meant to keep running and
//      nothing is telling anyone it stopped. This matched the real gyore case
//      (last_run 10-11, status paused, nobody alerted).
//
//   2. status='active' but `last_run` is ancient relative to the task's cadence.
//      next_run can look healthy (freshly rolled forward) while the task has not
//      actually SUCCEEDED in many cadences -- e.g. a task that keeps hitting a
//      non-'fired' verdict whose next_run still advances, or a last_run that
//      fell far behind. The stuck sentinel keys off next_run, not last_run, so
//      it cannot see this.
//
// Like the stuck sentinel, this watches the OUTCOME (overdue-paused / stale
// last_run) rather than any single cause, keeps its own episode table so the
// cap is per-episode not per-lifetime, and reuses the shared operator-alert
// delivery seam (operator-alert.ts -> sendTelegramMessage, the direct-HTTPS
// path that survives a dead channel pipe) rather than inventing a new one.
import { CronExpressionParser } from 'cron-parser'
import { logger } from '../logger.js'
import { classifyTelegramSendError } from '../pending-retries.js'
import { defaultDeliver, type AlertDeliver } from './operator-alert.js'

/**
 * How long a PAUSED recurring task may sit overdue before it is treated as a
 * silent outage rather than a deliberate short pause. 3 days: long enough that a
 * routine same-day pause (debugging, a one-off skip) is never flagged, short
 * enough that a forgotten pause surfaces within a sensible window. Mirrors the
 * card spec's "overdue > 3 days".
 */
export const PAUSED_OVERDUE_THRESHOLD_S = 3 * 24 * 60 * 60

/**
 * A stale-active task is one whose last SUCCESSFUL run is older than this many
 * cadences. 3x: one missed cadence is noise (a single skipped fire, a restart),
 * two is suspicious, three is a pattern. Matches the spec's "last_run older than
 * ~3x its cron cadence". Named so the FP boundary is one obvious knob.
 */
export const STALE_ACTIVE_CADENCE_MULTIPLIER = 3

/**
 * Fallback staleness threshold for an active task whose cron cadence cannot be
 * estimated (unparseable or pathological schedule). We cannot compute 3x an
 * unknown cadence, so we fall back to a conservative fixed window -- the same
 * 3-day bar the paused arm uses. A real cadence estimate is always preferred
 * (see estimateCadenceS); this only catches the rare un-estimable case.
 */
export const STALE_ACTIVE_FALLBACK_THRESHOLD_S = 3 * 24 * 60 * 60

// Same timezone the scheduler parses every cron in (noa-scheduler.ts). Kept a
// local const rather than imported from there to avoid a circular import (the
// scheduler imports this module's sweep function).
const TZ = 'Europe/Budapest'

type SentinelDb = {
  prepare(sql: string): {
    run(...params: unknown[]): { changes: number }
    get(...params: unknown[]): unknown
    all(...params: unknown[]): unknown[]
  }
  exec(sql: string): unknown
}

export type StalledKind = 'paused_too_long' | 'stale_active'

export interface SilentlyStalledView {
  taskId: string
  agent: string
  kind: StalledKind
  schedule: string
  /** How far past "expected" the task is, in seconds (overdue for paused, staleness for active). */
  overdueS: number
  lastRun: number | null
  nextRun: number
  firstSeen: number
}

/**
 * Estimate a cron's cadence in seconds from two consecutive occurrences.
 *
 * cron-parser is already a repo dependency (used by computeNextRun), so no new
 * dep. Returns null when the schedule cannot be parsed OR resolves to fewer than
 * two future occurrences (an expired single-date cron, e.g. `0 10 30 11 *` whose
 * date has passed) -- the caller treats a null cadence as "not a recurring task
 * we can reason about" and excludes it.
 */
export function estimateCadenceS(schedule: string, fromMs: number): number | null {
  try {
    const expr = CronExpressionParser.parse(schedule, { tz: TZ, currentDate: new Date(fromMs) })
    const first = expr.next().getTime()
    const second = expr.next().getTime()
    const cadenceS = Math.round((second - first) / 1000)
    return cadenceS > 0 ? cadenceS : null
  } catch {
    return null
  }
}

/**
 * True if the cron cannot be parsed, OR resolves to NO further occurrence from
 * `fromMs` (a bounded cron whose window has passed). Both mean the task is not a
 * recurring task we can reason about, so it is excluded from every arm.
 */
function isUnparseableOrExpired(schedule: string, fromMs: number): boolean {
  try {
    const expr = CronExpressionParser.parse(schedule, { tz: TZ, currentDate: new Date(fromMs) })
    expr.next()
    return false
  } catch {
    // cron-parser throws "Out of the timespan range" when a bounded cron has no
    // future occurrence; a malformed cron throws too. Either way: exclude.
    return true
  }
}

/**
 * True if the cron pins BOTH a specific day-of-month AND a specific month to
 * single literal values (e.g. `0 10 30 11 *` = Nov 30 every year). Standard
 * 5-field cron has no year field, so such a schedule technically "recurs"
 * annually -- but as a once-a-year calendar date it is effectively a one-time /
 * single-date task: a frozen next_run from last year's slot while paused is NOT
 * a silent-stall, and 3-days-overdue is meaningless against a 365-day cadence.
 * The card spec calls these out explicitly ("a `0 10 30 11 *` style single-date
 * cron that has already passed"). Excluded from both arms.
 */
function isSingleCalendarDateCron(schedule: string): boolean {
  const parts = schedule.trim().split(/\s+/)
  if (parts.length < 5) return false
  // 5-field: min hour dom month dow. (A 6-field cron with seconds shifts by one,
  // but the fleet uses 5-field schedules; be conservative and only match the
  // canonical 5-field shape.)
  if (parts.length !== 5) return false
  const [, , dom, month] = parts
  const isLiteral = (f: string) => /^\d+$/.test(f)
  return isLiteral(dom) && isLiteral(month)
}

/**
 * Create the sentinel's own episode table if absent. Called every sweep for the
 * same reason the stuck sentinel does: the live noa.db is not rebuilt from
 * schema-noa.sql and runSweepTick is reachable without startScheduleRunner, so a
 * missing table would throw inside the tick.
 */
export function ensurePausedStaleActiveSentinelTable(db: SentinelDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS paused_stale_active_alerts (
      task_id       TEXT PRIMARY KEY,
      kind          TEXT NOT NULL,
      first_seen    INTEGER NOT NULL,
      alert_sent_at INTEGER
    )
  `)
}

type TaskRow = {
  id: string
  agent: string
  schedule: string
  next_run: number
  last_run: number | null
  status: string
  one_shot: number
}

/**
 * Read-only: recurring tasks that are silently stalled, oldest-stalled first.
 *
 * Excludes one_shot tasks, expired single-date crons, and anything that is not
 * genuinely overdue. The two arms:
 *   - paused_too_long: status='paused', overdue (nextRun) by > 3 days.
 *   - stale_active:    status='active', last_run older than 3x cadence.
 *     Requires a PRIOR last_run: a never-run active task (last_run NULL) is the
 *     stuck sentinel's territory (next_run drift), not ours -- avoids a double
 *     report of the same underlying wedge.
 */
export function findSilentlyStalledTasks(db: SentinelDb, nowS: number): SilentlyStalledView[] {
  const nowMs = nowS * 1000
  // one_shot defaults to 0 even on a DB that predates the column IF the column
  // exists; a truly ancient DB without it is handled by COALESCE on a missing
  // column being impossible -- the ensure* step does not add it, so callers that
  // run against the live DB have it via applyBBlockColumns. Guard the SELECT so a
  // missing column does not throw: read it defensively.
  const rows = db.prepare(`
    SELECT id, agent, schedule, next_run, last_run, status,
           COALESCE(one_shot, 0) AS one_shot
      FROM scheduled_tasks
     WHERE status IN ('paused', 'active')
  `).all() as TaskRow[]

  const views: SilentlyStalledView[] = []

  for (const r of rows) {
    if (r.one_shot) continue
    // Exclude non-recurring / un-reasonable schedules from BOTH arms: malformed
    // or expired crons, and fixed single-calendar-date crons (annual one-offs).
    if (isUnparseableOrExpired(r.schedule, nowMs)) continue
    if (isSingleCalendarDateCron(r.schedule)) continue

    if (r.status === 'paused') {
      const overdueS = nowS - r.next_run
      if (overdueS > PAUSED_OVERDUE_THRESHOLD_S) {
        views.push({
          taskId: r.id, agent: r.agent, kind: 'paused_too_long', schedule: r.schedule,
          overdueS, lastRun: r.last_run, nextRun: r.next_run, firstSeen: nowS,
        })
      }
      continue
    }

    // status === 'active': stale-active arm. Needs a prior successful run.
    if (r.last_run == null) continue
    const cadenceS = estimateCadenceS(r.schedule, nowMs)
    const thresholdS = cadenceS == null
      ? STALE_ACTIVE_FALLBACK_THRESHOLD_S
      : cadenceS * STALE_ACTIVE_CADENCE_MULTIPLIER
    const stalenessS = nowS - r.last_run
    if (stalenessS > thresholdS) {
      views.push({
        taskId: r.id, agent: r.agent, kind: 'stale_active', schedule: r.schedule,
        overdueS: stalenessS, lastRun: r.last_run, nextRun: r.next_run, firstSeen: nowS,
      })
    }
  }

  views.sort((a, b) => b.overdueS - a.overdueS)
  return views
}

/** Claim the alert for this episode. Guarded on NULL so two ticks cannot both win. */
function claimAlert(db: SentinelDb, taskId: string, nowS: number): boolean {
  return db.prepare(
    `UPDATE paused_stale_active_alerts SET alert_sent_at = ?
      WHERE task_id = ? AND alert_sent_at IS NULL`,
  ).run(nowS, taskId).changes > 0
}

function releaseAlert(db: SentinelDb, taskId: string): void {
  db.prepare(`UPDATE paused_stale_active_alerts SET alert_sent_at = NULL WHERE task_id = ?`).run(taskId)
}

function daysHoursMinutes(seconds: number): string {
  const d = Math.floor(seconds / 86400)
  const h = Math.floor((seconds % 86400) / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  if (d > 0) return `${d} nap ${h} ora`
  if (h > 0) return `${h} ora ${m} perc`
  return `${m} perc`
}

export function formatSilentlyStalledAlert(view: SilentlyStalledView): string {
  const lastRun = view.lastRun != null ? new Date(view.lastRun * 1000).toLocaleString('hu-HU') : 'soha'
  const noticed = new Date(view.firstSeen * 1000).toLocaleString('hu-HU')

  if (view.kind === 'paused_too_long') {
    return [
      `[Marveen scheduler] A(z) "${view.taskId}" (${view.agent}) ismetlodo feladat SZUNETELTETVE van, es mar ${daysHoursMinutes(view.overdueS)} ota lekeste az esedekes idopontjat -- tehat csendben nem fut.`,
      `Utemezes: ${view.schedule}. Utolso lefutas: ${lastRun}. Eloszor eszlelve: ${noticed}.`,
      'Ha szandekos a szunet, oldd fel a riasztast (reactivald a feladatot, vagy toröld, ha mar nem kell). Ha nem: dashboard /Utemezesek -> allitsd vissza aktivra.',
    ].join('\n')
  }

  return [
    `[Marveen scheduler] A(z) "${view.taskId}" (${view.agent}) AKTIV ismetlodo feladat utolso sikeres lefutasa ${daysHoursMinutes(view.overdueS)} ota volt, tobb mint 3x a ciklusideje -- tehat aktivnak latszik, de csendben nem fut le.`,
    `Utemezes: ${view.schedule}. Utolso lefutas: ${lastRun}. Eloszor eszlelve: ${noticed}.`,
    'Feloldas: dashboard /Utemezesek -> nezd meg az agens paneljet (fut-e a session) es a feladat utolso eredmenyet. A riasztas magatol megszunik, amint a feladat legkozelebb sikeresen lefut.',
  ].join('\n')
}

/**
 * Escalate one stalled task, at most once per episode. Order and failure
 * handling mirror the stuck sentinel: stamp before the network call, release on
 * a TRANSIENT failure, keep on a PERMANENT one.
 */
export function sendSilentlyStalledAlert(
  view: SilentlyStalledView,
  nowS: number,
  db: SentinelDb,
  deliver: AlertDeliver = defaultDeliver,
): void {
  if (!claimAlert(db, view.taskId, nowS)) return

  void deliver(formatSilentlyStalledAlert(view)).then(
    () => {
      logger.info(
        { task: view.taskId, agent: view.agent, kind: view.kind, overdueS: view.overdueS },
        'scheduler: paused/stale-active sentinel alert sent',
      )
    },
    (err: unknown) => {
      const kind = classifyTelegramSendError(err instanceof Error ? err.message : String(err))
      if (kind === 'transient') {
        logger.warn({ err, task: view.taskId },
          'scheduler: paused/stale-active alert failed (transient), clearing stamp for retry')
        releaseAlert(db, view.taskId)
      } else {
        logger.warn({ err, task: view.taskId },
          'scheduler: paused/stale-active alert failed (permanent), stamp kept to avoid a 60s spin')
      }
    },
  )
}

/**
 * One sentinel pass: reconcile the episode table against reality, then escalate
 * whatever is newly stalled. The reconcile half (DELETE anything no longer
 * stalled) is what makes the cap per-episode: a task that recovers -- last_run
 * advances OR it is reactivated and fresh -- drops its row, so a later lapse
 * alerts again.
 */
export function sweepSilentlyStalledTasks(
  nowS: number,
  db: SentinelDb,
  deliver: AlertDeliver = defaultDeliver,
): void {
  ensurePausedStaleActiveSentinelTable(db)

  const stalled = findSilentlyStalledTasks(db, nowS)
  const stalledIds = new Set(stalled.map((v) => v.taskId))

  // Episode boundary: anything no longer stalled (recovered, reactivated,
  // deleted) drops its row. With nothing stalled this clears the table.
  for (const row of db.prepare('SELECT task_id FROM paused_stale_active_alerts').all() as { task_id: string }[]) {
    if (!stalledIds.has(row.task_id)) {
      db.prepare('DELETE FROM paused_stale_active_alerts WHERE task_id = ?').run(row.task_id)
    }
  }

  for (const view of stalled) {
    // INSERT OR IGNORE: first_seen/kind belong to the first observation of THIS
    // episode and must not drift forward on every tick.
    db.prepare('INSERT OR IGNORE INTO paused_stale_active_alerts (task_id, kind, first_seen) VALUES (?, ?, ?)')
      .run(view.taskId, view.kind, nowS)
    const seen = db.prepare('SELECT first_seen FROM paused_stale_active_alerts WHERE task_id = ?')
      .get(view.taskId) as { first_seen: number } | undefined

    sendSilentlyStalledAlert({ ...view, firstSeen: seen?.first_seen ?? nowS }, nowS, db, deliver)
  }
}
