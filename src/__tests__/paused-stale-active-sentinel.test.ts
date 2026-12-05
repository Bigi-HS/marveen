import { describe, it, expect, beforeEach, vi } from 'vitest'
import Database from 'better-sqlite3'
import {
  PAUSED_OVERDUE_THRESHOLD_S,
  STALE_ACTIVE_CADENCE_MULTIPLIER,
  STALE_ACTIVE_FALLBACK_THRESHOLD_S,
  ensurePausedStaleActiveSentinelTable,
  estimateCadenceS,
  findSilentlyStalledTasks,
  formatSilentlyStalledAlert,
  sweepSilentlyStalledTasks,
} from '../web/paused-stale-active-sentinel.js'

// A real (in-memory) DB throughout, mirroring stuck-task-sentinel.test.ts: the
// once-per-episode cap IS the `alert_sent_at IS NULL` guard on the UPDATE and
// the episode reset IS a DELETE. Both are SQL, so asserting them against a mock
// would assert nothing.
function freshDb(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE scheduled_tasks (
      id TEXT PRIMARY KEY,
      agent TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'task',
      description TEXT,
      prompt TEXT,
      schedule TEXT NOT NULL,
      next_run INTEGER NOT NULL,
      last_run INTEGER,
      last_result TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      created_at INTEGER NOT NULL DEFAULT 0,
      one_shot INTEGER NOT NULL DEFAULT 0
    );
  `)
  ensurePausedStaleActiveSentinelTable(db)
  return db
}

// A fixed, cron-friendly "now": 2027-01-15 12:00:00 UTC. Using a real calendar
// instant (not a synthetic epoch) matters because cadence estimation re-parses
// the cron against this instant, so it must be a point the cron can resolve.
const NOW_S = Math.floor(Date.UTC(2027, 0, 15, 12, 0, 0) / 1000)
const DAY_S = 24 * 60 * 60

function addTask(
  db: Database.Database,
  id: string,
  opts: {
    status?: string
    agent?: string
    schedule?: string
    nextRun?: number
    lastRun?: number | null
    lastResult?: string | null
    oneShot?: boolean
  } = {},
): void {
  db.prepare(`
    INSERT INTO scheduled_tasks
      (id, agent, schedule, next_run, last_run, last_result, status, created_at, one_shot)
    VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
  `).run(
    id,
    opts.agent ?? 'claudia',
    opts.schedule ?? '0 * * * *', // hourly by default
    opts.nextRun ?? NOW_S + 600,
    opts.lastRun ?? null,
    opts.lastResult ?? null,
    opts.status ?? 'active',
    opts.oneShot ? 1 : 0,
  )
}

function sentinelRow(db: Database.Database, taskId: string) {
  return db.prepare('SELECT * FROM paused_stale_active_alerts WHERE task_id = ?').get(taskId) as
    | { task_id: string; first_seen: number; alert_sent_at: number | null }
    | undefined
}

// ---------------------------------------------------------------------------
// Cadence estimation
// ---------------------------------------------------------------------------

describe('estimateCadenceS', () => {
  it('estimates an hourly cron at ~3600s', () => {
    expect(estimateCadenceS('0 * * * *', NOW_S * 1000)).toBe(3600)
  })

  it('estimates a daily cron at ~86400s', () => {
    expect(estimateCadenceS('0 9 * * *', NOW_S * 1000)).toBe(DAY_S)
  })

  it('returns null for an unparseable cron (caller falls back to a fixed threshold)', () => {
    expect(estimateCadenceS('not a cron', NOW_S * 1000)).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

describe('findSilentlyStalledTasks', () => {
  let db: Database.Database
  beforeEach(() => { db = freshDb() })

  it('fires for a paused recurring task overdue more than 3 days', () => {
    addTask(db, 'paused-long', {
      status: 'paused',
      schedule: '0 9 * * *',
      nextRun: NOW_S - 4 * DAY_S,
      lastRun: NOW_S - 5 * DAY_S,
    })
    const [view] = findSilentlyStalledTasks(db, NOW_S)
    expect(view).toMatchObject({ taskId: 'paused-long', kind: 'paused_too_long' })
  })

  it('does NOT fire for a paused task overdue by LESS than 3 days', () => {
    addTask(db, 'paused-short', {
      status: 'paused',
      schedule: '0 9 * * *',
      nextRun: NOW_S - 2 * DAY_S,
      lastRun: NOW_S - 2 * DAY_S,
    })
    expect(findSilentlyStalledTasks(db, NOW_S)).toEqual([])
  })

  it('fires for an active task whose last_run is older than 3x its cadence (stale-active)', () => {
    // Hourly task, last_run 10h ago -> 10 > 3x1h. Stale.
    addTask(db, 'stale-active', {
      status: 'active',
      schedule: '0 * * * *',
      nextRun: NOW_S + 600,
      lastRun: NOW_S - 10 * 3600,
    })
    const [view] = findSilentlyStalledTasks(db, NOW_S)
    expect(view).toMatchObject({ taskId: 'stale-active', kind: 'stale_active' })
  })

  it('does NOT fire for a fresh active task within its cadence window', () => {
    // Daily task that ran this morning: last_run 2h ago, 3x cadence = 3 days. Fresh.
    addTask(db, 'fresh-active', {
      status: 'active',
      schedule: '0 9 * * *',
      nextRun: NOW_S + DAY_S,
      lastRun: NOW_S - 2 * 3600,
    })
    expect(findSilentlyStalledTasks(db, NOW_S)).toEqual([])
  })

  it('EXCLUDES a one_shot task even if paused and overdue', () => {
    addTask(db, 'one-shot-paused', {
      status: 'paused',
      schedule: '0 10 15 1 *',
      nextRun: NOW_S - 10 * DAY_S,
      lastRun: NOW_S - 10 * DAY_S,
      oneShot: true,
    })
    expect(findSilentlyStalledTasks(db, NOW_S)).toEqual([])
  })

  it('EXCLUDES an already-passed single-date cron (expired one-time task)', () => {
    // A single calendar date in the past (Nov 30) -- it will never recur, so a
    // frozen next_run is correct, not a silent stall.
    addTask(db, 'single-date-past', {
      status: 'paused',
      schedule: '0 10 30 11 *',
      nextRun: NOW_S - 46 * DAY_S,
      lastRun: NOW_S - 46 * DAY_S,
    })
    expect(findSilentlyStalledTasks(db, NOW_S)).toEqual([])
  })

  it('ignores a deleted task', () => {
    addTask(db, 'deleted', {
      status: 'deleted',
      schedule: '0 9 * * *',
      nextRun: NOW_S - 10 * DAY_S,
      lastRun: NOW_S - 10 * DAY_S,
    })
    expect(findSilentlyStalledTasks(db, NOW_S)).toEqual([])
  })

  it('does NOT double-report a task via both the stuck-next_run AND this sentinel class', () => {
    // An active, never-run task (last_run NULL) that is fresh must not be flagged
    // stale-active on a NULL last_run. The stale-active arm requires a prior run.
    addTask(db, 'never-run-active', {
      status: 'active',
      schedule: '0 * * * *',
      nextRun: NOW_S + 600,
      lastRun: null,
    })
    expect(findSilentlyStalledTasks(db, NOW_S)).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Bookkeeping + escalation (dedup / episode reset)
// ---------------------------------------------------------------------------

describe('sweepSilentlyStalledTasks', () => {
  let db: Database.Database
  beforeEach(() => { db = freshDb() })

  it('alerts exactly once per episode for a paused-too-long task', () => {
    addTask(db, 'paused-long', {
      status: 'paused', schedule: '0 9 * * *',
      nextRun: NOW_S - 4 * DAY_S, lastRun: NOW_S - 5 * DAY_S,
    })
    const deliver = vi.fn(() => Promise.resolve())

    sweepSilentlyStalledTasks(NOW_S, db, deliver)
    sweepSilentlyStalledTasks(NOW_S + 60, db, deliver)
    sweepSilentlyStalledTasks(NOW_S + 120, db, deliver)

    expect(deliver).toHaveBeenCalledOnce()
  })

  it('clears the episode when the task is reactivated, so a later lapse alerts again', () => {
    addTask(db, 'paused-long', {
      status: 'paused', schedule: '0 9 * * *',
      nextRun: NOW_S - 4 * DAY_S, lastRun: NOW_S - 5 * DAY_S,
    })
    const deliver = vi.fn(() => Promise.resolve())

    sweepSilentlyStalledTasks(NOW_S, db, deliver)
    expect(deliver).toHaveBeenCalledOnce()

    // Reactivated + ran: active and fresh.
    db.prepare(`UPDATE scheduled_tasks SET status='active', last_run=?, next_run=? WHERE id='paused-long'`)
      .run(NOW_S + 60, NOW_S + DAY_S)
    sweepSilentlyStalledTasks(NOW_S + 120, db, deliver)
    expect(sentinelRow(db, 'paused-long')).toBeUndefined()

    // Paused again, months later, and overdue -> a cap that never resets is a mute.
    db.prepare(`UPDATE scheduled_tasks SET status='paused', next_run=?, last_run=? WHERE id='paused-long'`)
      .run(NOW_S - 4 * DAY_S, NOW_S - 5 * DAY_S)
    sweepSilentlyStalledTasks(NOW_S + 180, db, deliver)
    expect(deliver).toHaveBeenCalledTimes(2)
  })

  it('clears the episode when a stale-active task last_run advances', () => {
    addTask(db, 'stale-active', {
      status: 'active', schedule: '0 * * * *',
      nextRun: NOW_S + 600, lastRun: NOW_S - 10 * 3600,
    })
    const deliver = vi.fn(() => Promise.resolve())

    sweepSilentlyStalledTasks(NOW_S, db, deliver)
    expect(deliver).toHaveBeenCalledOnce()

    // last_run advanced -> fresh again.
    db.prepare(`UPDATE scheduled_tasks SET last_run=? WHERE id='stale-active'`).run(NOW_S - 60)
    sweepSilentlyStalledTasks(NOW_S + 60, db, deliver)
    expect(sentinelRow(db, 'stale-active')).toBeUndefined()
  })

  it('fires for a stale-active task via the full sweep', () => {
    addTask(db, 'stale-active', {
      status: 'active', schedule: '0 * * * *',
      nextRun: NOW_S + 600, lastRun: NOW_S - 10 * 3600,
    })
    const deliver = vi.fn(() => Promise.resolve())
    sweepSilentlyStalledTasks(NOW_S, db, deliver)
    expect(deliver).toHaveBeenCalledOnce()
  })

  it('does NOT fire for a fresh active task within cadence', () => {
    addTask(db, 'fresh', {
      status: 'active', schedule: '0 9 * * *',
      nextRun: NOW_S + DAY_S, lastRun: NOW_S - 2 * 3600,
    })
    const deliver = vi.fn(() => Promise.resolve())
    sweepSilentlyStalledTasks(NOW_S, db, deliver)
    expect(deliver).not.toHaveBeenCalled()
  })

  it('does NOT fire for a short-paused (<3 days) task', () => {
    addTask(db, 'paused-short', {
      status: 'paused', schedule: '0 9 * * *',
      nextRun: NOW_S - 2 * DAY_S, lastRun: NOW_S - 2 * DAY_S,
    })
    const deliver = vi.fn(() => Promise.resolve())
    sweepSilentlyStalledTasks(NOW_S, db, deliver)
    expect(deliver).not.toHaveBeenCalled()
  })

  it('does NOT fire for a one_shot/expired single-date paused task', () => {
    addTask(db, 'one-shot', {
      status: 'paused', schedule: '0 10 15 1 *',
      nextRun: NOW_S - 10 * DAY_S, lastRun: NOW_S - 10 * DAY_S, oneShot: true,
    })
    const deliver = vi.fn(() => Promise.resolve())
    sweepSilentlyStalledTasks(NOW_S, db, deliver)
    expect(deliver).not.toHaveBeenCalled()
  })

  it('stamps BEFORE delivering, so a slow send cannot let the next tick duplicate', () => {
    addTask(db, 'stale-active', {
      status: 'active', schedule: '0 * * * *',
      nextRun: NOW_S + 600, lastRun: NOW_S - 10 * 3600,
    })
    let stampAtDeliveryTime: number | null = 'unset' as never
    const deliver = vi.fn(() => {
      stampAtDeliveryTime = sentinelRow(db, 'stale-active')?.alert_sent_at ?? null
      return Promise.resolve()
    })
    sweepSilentlyStalledTasks(NOW_S, db, deliver)
    expect(stampAtDeliveryTime).toBe(NOW_S)
  })

  it('releases the stamp on a TRANSIENT failure so the next tick can retry', async () => {
    addTask(db, 'stale-active', {
      status: 'active', schedule: '0 * * * *',
      nextRun: NOW_S + 600, lastRun: NOW_S - 10 * 3600,
    })
    const deliver = vi.fn(() => Promise.reject(new Error('fetch failed')))
    sweepSilentlyStalledTasks(NOW_S, db, deliver)
    await vi.waitFor(() => expect(sentinelRow(db, 'stale-active')?.alert_sent_at).toBeNull())
  })

  it('KEEPS the stamp on a PERMANENT failure so a bad config does not spin every 60s', async () => {
    addTask(db, 'stale-active', {
      status: 'active', schedule: '0 * * * *',
      nextRun: NOW_S + 600, lastRun: NOW_S - 10 * 3600,
    })
    const deliver = vi.fn(() => Promise.reject(new Error('Telegram API 400: chat not found')))
    sweepSilentlyStalledTasks(NOW_S, db, deliver)
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledOnce())
    expect(sentinelRow(db, 'stale-active')?.alert_sent_at).toBe(NOW_S)
  })

  it('creates its own table, so a live DB predating this feature is not a crash', () => {
    const bare = new Database(':memory:')
    bare.exec(`
      CREATE TABLE scheduled_tasks (
        id TEXT PRIMARY KEY, agent TEXT NOT NULL, schedule TEXT NOT NULL,
        next_run INTEGER NOT NULL, last_run INTEGER, last_result TEXT,
        status TEXT NOT NULL DEFAULT 'active', one_shot INTEGER NOT NULL DEFAULT 0
      );
    `)
    bare.prepare(`
      INSERT INTO scheduled_tasks (id, agent, schedule, next_run, last_run, status, one_shot)
      VALUES ('stale-active', 'claudia', '0 * * * *', ?, ?, 'active', 0)
    `).run(NOW_S + 600, NOW_S - 10 * 3600)
    const deliver = vi.fn(() => Promise.resolve())

    expect(() => sweepSilentlyStalledTasks(NOW_S, bare, deliver)).not.toThrow()
    expect(deliver).toHaveBeenCalledOnce()
  })
})

// ---------------------------------------------------------------------------
// Message
// ---------------------------------------------------------------------------

describe('formatSilentlyStalledAlert', () => {
  it('names the task, agent, staleness and a resolving step for a paused-too-long task', () => {
    const text = formatSilentlyStalledAlert({
      taskId: 'reuma-reminder',
      agent: 'claudia',
      kind: 'paused_too_long',
      schedule: '0 9 * * *',
      overdueS: 4 * DAY_S,
      lastRun: NOW_S - 5 * DAY_S,
      nextRun: NOW_S - 4 * DAY_S,
      firstSeen: NOW_S,
    })
    expect(text).toContain('reuma-reminder')
    expect(text).toContain('claudia')
    expect(text.toLowerCase()).toContain('utemezesek')
    expect(text).not.toContain('1970')
  })

  it('distinguishes a paused_too_long message from a stale_active one', () => {
    const base = {
      taskId: 't', agent: 'a', schedule: '0 * * * *',
      overdueS: 10 * 3600, lastRun: NOW_S - 10 * 3600, nextRun: NOW_S + 600,
      firstSeen: NOW_S,
    }
    const paused = formatSilentlyStalledAlert({ ...base, kind: 'paused_too_long' })
    const stale = formatSilentlyStalledAlert({ ...base, kind: 'stale_active' })
    expect(paused).not.toBe(stale)
  })
})

// Touch the fallback constant so an unused-export regression is caught, and
// document the relationship between the knobs.
describe('thresholds', () => {
  it('exposes a 3-day paused threshold, a cadence multiplier, and a fixed fallback', () => {
    expect(PAUSED_OVERDUE_THRESHOLD_S).toBe(3 * DAY_S)
    expect(STALE_ACTIVE_CADENCE_MULTIPLIER).toBe(3)
    expect(STALE_ACTIVE_FALLBACK_THRESHOLD_S).toBe(3 * DAY_S)
  })
})
