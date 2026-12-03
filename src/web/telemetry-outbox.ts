// Tier-B telemetry outbox (card 8b3b0408, P0 PR-2, spec §3c).
//
// Tier-A events (tool-call, skill-load, mcp-call, memory-read) are best-effort:
// a dashboard-down window drops them and we do NOT retry. Tier-B events (cost,
// session-wake, incident, handoff) are at-least-once: losing one makes a
// P8 benefit-number false, so they MUST survive a dashboard-down window.
//
// Mechanism (spec §3c, two-layer reliability):
//   WRITE   -- when a Tier-B POST to /api/telemetry cannot be delivered (POST
//              fails / dashboard down), the source appends the event as one
//              append-only JSONL line to store/.telemetry-outbox.jsonl.
//   REPLAY  -- on the next cycle (and at boot) the outstanding events are
//              re-POSTed, ACK-gated: a successful ACK (2xx insert OR a typed
//              { duplicate: true } dedup collision) marks the event delivered
//              and stops retrying it; a failed POST leaves it outstanding.
//   DEDUP   -- idempotency key = the event's meta.event_key. The server's
//              partial UNIQUE index idx_tel_event_key (telemetry.ts:41-45) makes
//              a replayed event a no-op row-wise; the handler surfaces that as
//              { ok: true, duplicate: true } (route telemetry.ts:70), which this
//              module treats as a successful ACK, NOT a retry. So at-least-once
//              delivery + server-side idempotency = exactly-once-as-seen.
//
// Append-only + the pending/delivered pairing mirror the delivery-ack.ts
// substrate so a torn final write or a crash mid-cycle is always safe: a crash
// after the server persisted the row but before the delivered-mark landed just
// re-delivers on restart and hits the dedup (duplicate ACK) -> no second row.
//
// The pure parse/record helpers are dependency-free (unit-testable without fs or
// HTTP); the thin fs seam (appendOutboxPending / replayTelemetryOutbox) is the
// only IO and is wrapped so an outbox failure never blocks the caller.

import { existsSync, readFileSync, appendFileSync } from 'node:fs'

// Durable, delivery-independent Tier-B outbox trail. Lives under the gitignored
// store/ (same substrate as the delivery sentinels). Relative so callers resolve
// it against MARVEEN_ROOT; tests pass an absolute temp path.
export const TELEMETRY_OUTBOX_SENTINEL = 'store/.telemetry-outbox.jsonl'

const OUTBOX_PENDING_EVENT = 'telemetry-outbox-pending'
const OUTBOX_DELIVERED_EVENT = 'telemetry-outbox-delivered'

// ---------------------------------------------------------------------------
// Event shape + ACK semantics
// ---------------------------------------------------------------------------

// A Tier-B telemetry event, as POSTed to /api/telemetry. Mirrors
// TelemetryEventInput but kept local so this module stays dependency-free of the
// store layer (the deliver fn is injected). meta MUST carry an event_key.
export interface OutboxEvent {
  ts?: number
  actor: string
  verb: string
  object?: string
  object_type?: string
  weight?: number
  model?: string
  tokens_in?: number
  tokens_out?: number
  cost_usd?: number
  status?: string
  meta?: unknown
}

// The result of attempting to deliver one event. Modeled on the two success
// bodies of POST /api/telemetry: { ok: true } (201 insert) and
// { ok: true, duplicate: true } (200 dedup collision). A delivery failure
// (dashboard down, 5xx, network error) is { ok: false }.
export interface OutboxDeliverResult {
  ok: boolean
  duplicate: boolean
}

// A successful ACK is EITHER a fresh insert OR a dedup collision. The dedup
// collision is the load-bearing case: it means the row is already persisted, so
// the event is delivered and MUST stop being retried -- a dedup is an ACK, never
// a retry (spec §3c, premortem RACE-01).
export function isSuccessfulAck(r: OutboxDeliverResult): boolean {
  return r.ok === true
}

// Pull the idempotency key out of an event's meta. Returns null when meta is
// absent or carries no string event_key -- such an event is Tier-A (best-effort)
// and has no business in the at-least-once outbox.
export function outboxEventKey(ev: OutboxEvent): string | null {
  const meta = ev.meta
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null
  const key = (meta as Record<string, unknown>)['event_key']
  return typeof key === 'string' && key.length > 0 ? key : null
}

// ---------------------------------------------------------------------------
// Record serialization (pure)
// ---------------------------------------------------------------------------

// One JSONL line buffering a Tier-B event that could not be delivered. The full
// event is embedded (`ev`) so a restart can replay it with no other state.
// Pure (clock injected) so it is unit-testable; the fs append lives below.
export function outboxPendingRecord(ev: OutboxEvent, nowMs: number): string {
  const key = outboxEventKey(ev)
  if (key === null) {
    throw new Error('telemetry-outbox: cannot buffer an event without meta.event_key (Tier-A is best-effort)')
  }
  return JSON.stringify({
    event: OUTBOX_PENDING_EVENT,
    event_key: key,
    ts: nowMs,
    ev,
  })
}

// One JSONL line recording that `event_key` has been delivered (ACKed). Appending
// this CANCELS the matching pending record so replay stops retrying it. Pure.
export function outboxDeliveredRecord(eventKey: string, nowMs: number): string {
  return JSON.stringify({
    event: OUTBOX_DELIVERED_EVENT,
    event_key: eventKey,
    ts: nowMs,
  })
}

// ---------------------------------------------------------------------------
// Parse (pure)
// ---------------------------------------------------------------------------

export interface OutboxPendingEvent {
  event_key: string
  ts: number
  ev: OutboxEvent
}

// The Tier-B events still OUTSTANDING: every pending record whose event_key has
// no matching delivered record. Deduped by event_key (a torn double-write of the
// same pending line must not double-count). Blank / malformed / torn-final lines
// are skipped so a crash mid-append never throws. Pure: takes the raw file text.
//
// Returned in first-seen pending order so a caller replays oldest-buffered first.
export function parseOutboxOutstanding(raw: string): OutboxPendingEvent[] {
  const delivered = new Set<string>()
  const pending = new Map<string, OutboxPendingEvent>()

  for (const line of raw.split('\n')) {
    const t = line.trim()
    if (!t) continue
    let o: unknown
    try {
      o = JSON.parse(t)
    } catch {
      continue // skip a malformed / partially-written line
    }
    if (!o || typeof o !== 'object') continue
    const rec = o as Record<string, unknown>
    const key = rec['event_key']
    if (typeof key !== 'string' || key.length === 0) continue

    if (rec['event'] === OUTBOX_DELIVERED_EVENT) {
      delivered.add(key)
    } else if (rec['event'] === OUTBOX_PENDING_EVENT) {
      const ev = rec['ev']
      const ts = rec['ts']
      if (!ev || typeof ev !== 'object' || typeof ts !== 'number') continue
      if (pending.has(key)) continue // dedup a torn double-write
      pending.set(key, { event_key: key, ts, ev: ev as OutboxEvent })
    }
  }

  const out: OutboxPendingEvent[] = []
  for (const [key, rec] of pending) {
    if (delivered.has(key)) continue
    out.push(rec)
  }
  return out
}

// ---------------------------------------------------------------------------
// IO seam — append-only buffer + ACK-gated replay
// ---------------------------------------------------------------------------

// Append a Tier-B event to the outbox buffer (append-only, never a rewrite, so a
// concurrent append or a torn final write is always safe). Throws if the event
// has no meta.event_key (a Tier-A event has no idempotency key and must not enter
// the at-least-once path). The caller invokes this ONLY when the live POST to
// /api/telemetry failed -- a successful first POST never touches the outbox.
export function appendOutboxPending(path: string, ev: OutboxEvent, nowMs: number): void {
  const line = outboxPendingRecord(ev, nowMs) // throws on missing event_key
  appendFileSync(path, line + '\n')
}

export interface OutboxReplayResult {
  // Outstanding events delivered this run (fresh inserts + dedup ACKs).
  delivered: number
  // Outstanding events whose delivery failed this run (stay buffered for retry).
  stillPending: number
}

// Replay every outstanding Tier-B event through the injected deliver fn, ACK-
// gated. `deliver` is the HTTP POST (or any seam returning the typed result);
// `nowMs` stamps the delivered-marks (injected for determinism). Idempotent:
//   - a delivered event (fresh ACK or dedup ACK) gets a delivered-mark appended
//     so a later replay skips it;
//   - a failed delivery is left outstanding (no mark) for the next cycle;
//   - re-running on a fully-delivered outbox delivers nothing (no-op).
// The append-only delivered-marks mean a crash between the server-persist and the
// mark just re-delivers on restart and hits the server's dedup (duplicate ACK)
// -> no second row. Never throws on a missing file (nothing to replay).
export function replayTelemetryOutbox(
  path: string,
  deliver: (ev: OutboxEvent) => OutboxDeliverResult,
  nowMs: number = Date.now(),
): OutboxReplayResult {
  if (!existsSync(path)) return { delivered: 0, stillPending: 0 }

  const raw = readFileSync(path, 'utf-8')
  const outstanding = parseOutboxOutstanding(raw)

  let delivered = 0
  let stillPending = 0
  for (const p of outstanding) {
    let result: OutboxDeliverResult
    try {
      result = deliver(p.ev)
    } catch {
      // A thrown deliver (unexpected) is treated as a failure: leave outstanding.
      stillPending++
      continue
    }
    if (isSuccessfulAck(result)) {
      // ACK (insert OR dedup collision) -> mark delivered so replay stops here.
      appendFileSync(path, outboxDeliveredRecord(p.event_key, nowMs) + '\n')
      delivered++
    } else {
      stillPending++
    }
  }
  return { delivered, stillPending }
}
