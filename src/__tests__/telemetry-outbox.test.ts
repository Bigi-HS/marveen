// Tier-B telemetry outbox tests (card 8b3b0408, P0 PR-2, spec §3c).
//
// The outbox is the at-least-once buffer for Tier-B events (cost / session-wake /
// incident): when a POST to /api/telemetry cannot be delivered (dashboard down),
// the event is appended to an append-only JSONL buffer and replayed on the next
// ACK cycle. Idempotency key = the event's meta.event_key; a dedup collision
// (the server returns a typed { duplicate: true } ACK) counts as a SUCCESSFUL
// delivery, not a retry.
//
// Three required TDD scenarios (the premortem's sharp edges):
//   1. Concurrent-emit of the SAME event_key -> exactly ONE row persisted.
//   2. Dashboard-down -> event buffered, delivered on the next ACK cycle.
//   3. Replay-after-crash -> re-reading the outbox delivers without duplicates.

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { migrateTelemetryTables, insertTelemetryEventDedup } from '../web/telemetry.js'
import {
  outboxPendingRecord,
  outboxDeliveredRecord,
  parseOutboxOutstanding,
  isSuccessfulAck,
  appendOutboxPending,
  replayTelemetryOutbox,
  type OutboxEvent,
  type OutboxDeliverResult,
} from '../web/telemetry-outbox.js'

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function freshDir(): string {
  return mkdtempSync(join(tmpdir(), 'tel-outbox-'))
}

function freshDb(): Database.Database {
  const db = new Database(':memory:')
  migrateTelemetryTables(db)
  return db
}

function countRows(db: Database.Database): number {
  return db.prepare('SELECT COUNT(*) FROM telemetry_event').pluck().get() as number
}

function tierBEvent(event_key: string, verb = 'cost'): OutboxEvent {
  return { actor: 'runner', verb, object: 'nightly', meta: { event_key } }
}

// A deliver fn that writes straight to the local DB via the SAME dedup path the
// HTTP handler uses (route telemetry.ts:70). Returns the typed ACK result so the
// outbox replay can distinguish inserted / duplicate / failed exactly as it would
// from the { ok, duplicate } JSON body of POST /api/telemetry.
function dbDeliver(db: Database.Database) {
  return (ev: OutboxEvent): OutboxDeliverResult => {
    const r = insertTelemetryEventDedup(db, ev)
    return { ok: true, duplicate: r.duplicate }
  }
}

let dir: string
let outboxPath: string

beforeEach(() => {
  dir = freshDir()
  // A bare filename inside the temp dir (TELEMETRY_OUTBOX_SENTINEL embeds a
  // `store/` prefix that only exists in prod, not in the temp fixture dir).
  outboxPath = join(dir, '.telemetry-outbox.jsonl')
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe('outbox pure helpers', () => {
  it('isSuccessfulAck: a 201 insert ACK is success', () => {
    expect(isSuccessfulAck({ ok: true, duplicate: false })).toBe(true)
  })

  it('isSuccessfulAck: a typed duplicate:true ACK is success (dedup = ACK, not retry)', () => {
    expect(isSuccessfulAck({ ok: true, duplicate: true })).toBe(true)
  })

  it('isSuccessfulAck: a non-ok result (dashboard down / 5xx) is NOT success', () => {
    expect(isSuccessfulAck({ ok: false, duplicate: false })).toBe(false)
  })

  it('parseOutboxOutstanding: a pending with no delivered row is outstanding', () => {
    const raw = outboxPendingRecord(tierBEvent('k1'), 1000) + '\n'
    const out = parseOutboxOutstanding(raw)
    expect(out.map((e) => e.event_key)).toEqual(['k1'])
  })

  it('parseOutboxOutstanding: a pending cancelled by a later delivered row is NOT outstanding', () => {
    const raw =
      outboxPendingRecord(tierBEvent('k1'), 1000) + '\n' +
      outboxDeliveredRecord('k1', 2000) + '\n'
    expect(parseOutboxOutstanding(raw)).toEqual([])
  })

  it('parseOutboxOutstanding: dedups a torn double-write of the same pending event_key', () => {
    const line = outboxPendingRecord(tierBEvent('k1'), 1000)
    const raw = line + '\n' + line + '\n'
    expect(parseOutboxOutstanding(raw).length).toBe(1)
  })

  it('parseOutboxOutstanding: skips blank + malformed lines without throwing', () => {
    const raw =
      '\n' + 'not-json\n' +
      outboxPendingRecord(tierBEvent('k1'), 1000) + '\n' +
      '{"event":"garbage"}\n'
    expect(parseOutboxOutstanding(raw).map((e) => e.event_key)).toEqual(['k1'])
  })
})

// ---------------------------------------------------------------------------
// Scenario 1 — concurrent-emit of the SAME event_key -> exactly ONE row
// ---------------------------------------------------------------------------

describe('scenario 1: dedup holds under same-event_key emits', () => {
  it('two deliveries of the same event_key persist exactly ONE row; the 2nd is a duplicate ACK', () => {
    const db = freshDb()
    const ev = tierBEvent('dup-key')
    const first = dbDeliver(db)(ev)
    const second = dbDeliver(db)(ev)

    expect(first.duplicate).toBe(false)
    expect(second.duplicate).toBe(true)
    // the dedup collision is a SUCCESSFUL ack (not a retry)
    expect(isSuccessfulAck(second)).toBe(true)
    expect(countRows(db)).toBe(1)
  })

  it('a buffered event + a racing direct insert of the same key still yield ONE row on replay', () => {
    const db = freshDb()
    const ev = tierBEvent('race-key')
    // Direct insert (the "other" concurrent writer) lands first.
    insertTelemetryEventDedup(db, ev)
    // The outbox buffered the same event during the down-window; replay delivers it.
    appendOutboxPending(outboxPath, ev, 1000)
    const res = replayTelemetryOutbox(outboxPath, dbDeliver(db))

    expect(res.delivered).toBe(1)       // the collision counts as delivered (ACK)
    expect(res.stillPending).toBe(0)
    expect(countRows(db)).toBe(1)       // exactly one row persisted
    expect(parseOutboxOutstanding(readFileSync(outboxPath, 'utf-8'))).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Scenario 2 — dashboard-down -> buffered, then delivered on the next cycle
// ---------------------------------------------------------------------------

describe('scenario 2: dashboard-down buffer then deliver next cycle', () => {
  it('a Tier-B event that cannot be delivered is buffered as outstanding in the JSONL', () => {
    const db = freshDb()
    const ev = tierBEvent('down-key')

    // Cycle 1: dashboard DOWN -> deliver fn fails -> event buffered, NOT persisted.
    const downDeliver = (): OutboxDeliverResult => ({ ok: false, duplicate: false })
    appendOutboxPending(outboxPath, ev, 1000)
    const c1 = replayTelemetryOutbox(outboxPath, downDeliver)

    expect(c1.delivered).toBe(0)
    expect(c1.stillPending).toBe(1)
    expect(countRows(db)).toBe(0)
    expect(parseOutboxOutstanding(readFileSync(outboxPath, 'utf-8')).map((e) => e.event_key))
      .toEqual(['down-key'])

    // Cycle 2: dashboard UP -> replay delivers the buffered event exactly once.
    const c2 = replayTelemetryOutbox(outboxPath, dbDeliver(db))
    expect(c2.delivered).toBe(1)
    expect(c2.stillPending).toBe(0)
    expect(countRows(db)).toBe(1)
    expect(parseOutboxOutstanding(readFileSync(outboxPath, 'utf-8'))).toEqual([])
  })

  it('a partial down-window: some events deliver, the failed one stays outstanding', () => {
    const db = freshDb()
    appendOutboxPending(outboxPath, tierBEvent('ok-1'), 1000)
    appendOutboxPending(outboxPath, tierBEvent('fail-2'), 1001)

    // Deliver succeeds for ok-1, fails for fail-2 (dashboard flaps mid-cycle).
    const flappyDeliver = (ev: OutboxEvent): OutboxDeliverResult => {
      const key = (ev.meta as { event_key?: string } | undefined)?.event_key
      if (key === 'fail-2') return { ok: false, duplicate: false }
      return dbDeliver(db)(ev)
    }
    const res = replayTelemetryOutbox(outboxPath, flappyDeliver)

    expect(res.delivered).toBe(1)
    expect(res.stillPending).toBe(1)
    expect(countRows(db)).toBe(1)
    expect(parseOutboxOutstanding(readFileSync(outboxPath, 'utf-8')).map((e) => e.event_key))
      .toEqual(['fail-2'])
  })
})

// ---------------------------------------------------------------------------
// Scenario 3 — replay-after-crash -> no duplicates (idempotent replay)
// ---------------------------------------------------------------------------

describe('scenario 3: replay-after-crash is idempotent', () => {
  it('a crash AFTER server-persist but BEFORE the delivered-mark re-delivers with NO dup row', () => {
    const db = freshDb()
    const ev = tierBEvent('crash-key')

    // Buffer + deliver succeeds server-side (row persisted)...
    appendOutboxPending(outboxPath, ev, 1000)
    insertTelemetryEventDedup(db, ev)  // the server wrote the row
    // ...then CRASH before the outbox appended its delivered-mark. The pending
    // row is therefore still outstanding on restart (simulated: no delivered line).
    expect(parseOutboxOutstanding(readFileSync(outboxPath, 'utf-8')).map((e) => e.event_key))
      .toEqual(['crash-key'])

    // Restart: replay re-delivers. The server's UNIQUE index returns duplicate:true
    // -> treated as ACK -> marked delivered -> NO second row.
    const res = replayTelemetryOutbox(outboxPath, dbDeliver(db))
    expect(res.delivered).toBe(1)
    expect(res.stillPending).toBe(0)
    expect(countRows(db)).toBe(1)                // still exactly one row
    expect(parseOutboxOutstanding(readFileSync(outboxPath, 'utf-8'))).toEqual([])
  })

  it('replaying an already-fully-delivered outbox is a no-op (double replay safe)', () => {
    const db = freshDb()
    appendOutboxPending(outboxPath, tierBEvent('k1'), 1000)
    const r1 = replayTelemetryOutbox(outboxPath, dbDeliver(db))
    expect(r1.delivered).toBe(1)
    // Second replay on the same (now fully-delivered) outbox delivers nothing.
    const r2 = replayTelemetryOutbox(outboxPath, dbDeliver(db))
    expect(r2.delivered).toBe(0)
    expect(r2.stillPending).toBe(0)
    expect(countRows(db)).toBe(1)
  })

  it('a torn final pending line (crash mid-append) is skipped, the rest replays', () => {
    const db = freshDb()
    // Two good pending lines + a torn (half-written) third line with no newline.
    const good =
      outboxPendingRecord(tierBEvent('k1'), 1000) + '\n' +
      outboxPendingRecord(tierBEvent('k2'), 1001) + '\n'
    const torn = '{"event":"telemetry-outbox-pending","event_key":"k3","ev":{"act'
    writeFileSync(outboxPath, good + torn)

    const res = replayTelemetryOutbox(outboxPath, dbDeliver(db))
    expect(res.delivered).toBe(2)       // k1 + k2 delivered; torn k3 skipped
    expect(countRows(db)).toBe(2)
  })
})

// ---------------------------------------------------------------------------
// appendOutboxPending — append-only durability + meta.event_key requirement
// ---------------------------------------------------------------------------

describe('appendOutboxPending', () => {
  it('appends (never truncates): a second append keeps the first line', () => {
    appendOutboxPending(outboxPath, tierBEvent('k1'), 1000)
    appendOutboxPending(outboxPath, tierBEvent('k2'), 1001)
    const lines = readFileSync(outboxPath, 'utf-8').trim().split('\n')
    expect(lines.length).toBe(2)
    expect(parseOutboxOutstanding(readFileSync(outboxPath, 'utf-8')).map((e) => e.event_key).sort())
      .toEqual(['k1', 'k2'])
  })

  it('refuses to buffer an event with no meta.event_key (no idempotency key = not Tier-B)', () => {
    // A Tier-A event (no event_key) must NOT enter the outbox -- it is best-effort.
    expect(() => appendOutboxPending(outboxPath, { actor: 'x', verb: 'tool-call' }, 1000))
      .toThrow()
    expect(existsSync(outboxPath)).toBe(false)
  })

  it('creates the file on first append when it does not yet exist', () => {
    expect(existsSync(outboxPath)).toBe(false)
    appendOutboxPending(outboxPath, tierBEvent('k1'), 1000)
    expect(existsSync(outboxPath)).toBe(true)
  })
})
