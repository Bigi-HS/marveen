/**
 * v2-P6 Life-RPG data engine (card 2019f31a, spec store/v2-spec-p6-life-rpg-data.md).
 *
 * Provides the canonical life_event / life_state / life_quest schema,
 * the versioned XP-rule engine, and the ingest + recompute functions.
 *
 * Design invariants (spec §8 W1-W4):
 *  W1 – client-supplied xp/level/state fields are DROPPED at ingest; the
 *       server-side rule engine is the sole XP authority.
 *  W2 – life_state is a derived view; recomputeLifeState() is the ONLY
 *       write path and can be called at any time for consistency checks.
 *  W3 – every life_event row stores rule_version NOT NULL so a rule change
 *       can replay the full history deterministically.
 *  W4 – ingest (event persist) and derive (xp + state update) are
 *       decoupled; a derive failure never bubbles to the caller.
 */

import type { Database } from 'better-sqlite3'

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

export function migrateLifeRpgTables(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS life_event (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      ts           INTEGER NOT NULL,
      source       TEXT    NOT NULL,
      domain       TEXT    NOT NULL,
      kind         TEXT    NOT NULL,
      value        REAL,
      unit         TEXT,
      xp           INTEGER NOT NULL DEFAULT 0,
      rule_version TEXT    NOT NULL DEFAULT 'v1',
      confidence   TEXT    NOT NULL DEFAULT 'measured',
      meta         TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_life_ts     ON life_event(ts);
    CREATE INDEX IF NOT EXISTS idx_life_domain ON life_event(domain, ts);

    CREATE TABLE IF NOT EXISTS life_state (
      domain        TEXT    PRIMARY KEY,
      level         INTEGER NOT NULL DEFAULT 1,
      xp_total      INTEGER NOT NULL DEFAULT 0,
      streak_days   INTEGER NOT NULL DEFAULT 0,
      last_event_ts INTEGER,
      updated_at    INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS life_quest (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      domain       TEXT    NOT NULL,
      title        TEXT    NOT NULL,
      rule         TEXT    NOT NULL,
      target       REAL    NOT NULL,
      progress     REAL    NOT NULL DEFAULT 0,
      status       TEXT    NOT NULL DEFAULT 'active',
      period       TEXT    NOT NULL DEFAULT 'once',
      created_at   INTEGER NOT NULL,
      completed_at INTEGER
    );
  `)
}

// ---------------------------------------------------------------------------
// Versioned XP rule engine (v1)
// ---------------------------------------------------------------------------

export const CURRENT_RULE_VERSION = 'v1'

export interface LifeEventInput {
  ts: number
  source: string
  domain: string
  kind: string
  value?: number | null
  unit?: string | null
  confidence?: string
  meta?: Record<string, unknown>
}

/** Pure function: compute XP from event fields. Versioned so old rows replay. */
export function computeXp(
  domain: string,
  kind: string,
  value: number | null | undefined,
  ruleVersion: string,
): number {
  if (ruleVersion !== 'v1') return 0
  const v = value ?? 0
  switch (domain) {
    case 'fitness':
      if (kind === 'workout') return Math.min(Math.round(v * 2), 200)   // 2 XP/min, cap 200
      if (kind === 'rmssd')   return v >= 50 ? 10 : 5                   // recovery bonus
      return 0
    case 'learning':
      if (kind === 'srs-review') return Math.min(Math.round(v * 3), 150) // 3 XP/card
      if (kind === 'session')    return Math.min(Math.round(v), 100)      // 1 XP/min
      return 0
    case 'habit':
      return kind === 'journal' ? 15 : 5
    case 'nutrition':
      return kind === 'meal' ? 5 : 0
    case 'mind':
      return kind === 'sleep' && v >= 420 ? 20 : 0                       // 7h+ sleep
    default:
      return 0
  }
}

/** XP total required to reach a given level (simple quadratic curve). */
export function xpForLevel(level: number): number {
  return level <= 1 ? 0 : 100 * (level - 1) * (level - 1)
}

export function levelForXp(xpTotal: number): number {
  let level = 1
  while (xpForLevel(level + 1) <= xpTotal) level++
  return level
}

// ---------------------------------------------------------------------------
// Ingest (W4: append-only, derive is decoupled)
// ---------------------------------------------------------------------------

export interface IngestResult {
  id: number
  xp: number
  rule_version: string
}

/**
 * Persist one life_event row. The XP is computed server-side; any client-
 * supplied xp/level/state fields in the original HTTP body must be stripped
 * BEFORE calling this function (W1 enforcement is at the route layer).
 *
 * Returns the new row id + computed xp. Does NOT update life_state (W4).
 */
export function ingestLifeEvent(db: Database, input: LifeEventInput): IngestResult {
  const xp = computeXp(input.domain, input.kind, input.value ?? null, CURRENT_RULE_VERSION)
  const result = db.prepare(`
    INSERT INTO life_event (ts, source, domain, kind, value, unit, xp, rule_version, confidence, meta)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    input.ts,
    input.source,
    input.domain,
    input.kind,
    input.value ?? null,
    input.unit ?? null,
    xp,
    CURRENT_RULE_VERSION,
    input.confidence ?? 'measured',
    input.meta ? JSON.stringify(input.meta) : null,
  )
  return { id: result.lastInsertRowid as number, xp, rule_version: CURRENT_RULE_VERSION }
}

// ---------------------------------------------------------------------------
// Recompute (W2: sole write path for life_state)
// ---------------------------------------------------------------------------

export interface DomainState {
  domain: string
  level: number
  xp_total: number
  streak_days: number
  last_event_ts: number | null
}

/**
 * Recompute life_state for one domain from scratch. This is the ONLY
 * function that writes to life_state (W2). Can be called at any time;
 * stored == recomputed is the invariant.
 */
export function recomputeLifeState(db: Database, domain: string): DomainState {
  const rows = db.prepare(
    `SELECT xp, ts FROM life_event WHERE domain = ? ORDER BY ts ASC`,
  ).all(domain) as Array<{ xp: number; ts: number }>

  const xp_total = rows.reduce((s, r) => s + (r.xp ?? 0), 0)
  const level = levelForXp(xp_total)
  const last_event_ts = rows.length > 0 ? rows[rows.length - 1].ts : null

  // Streak: consecutive days with >= 1 event (simplistic: calendar-day UTC)
  const days = new Set(rows.map(r => Math.floor(r.ts / 86400000)))
  let streak = 0
  if (days.size > 0) {
    const today = Math.floor(Date.now() / 86400000)
    let d = today
    while (days.has(d)) { streak++; d-- }
  }

  const now = Date.now()
  db.prepare(`
    INSERT INTO life_state (domain, level, xp_total, streak_days, last_event_ts, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(domain) DO UPDATE SET
      level=excluded.level, xp_total=excluded.xp_total,
      streak_days=excluded.streak_days, last_event_ts=excluded.last_event_ts,
      updated_at=excluded.updated_at
  `).run(domain, level, xp_total, streak, last_event_ts, now)

  return { domain, level, xp_total, streak_days: streak, last_event_ts }
}

export function getLifeState(db: Database, domain: string): DomainState | null {
  return (db.prepare(`SELECT * FROM life_state WHERE domain = ?`).get(domain) as DomainState | undefined) ?? null
}
