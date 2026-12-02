// Fleet-health aggregator tests (card 1153683c).
//
// Two layers:
//  1. compute core (buildFleetHealthSnapshot + §3 reproducers) over injected deps
//     -- happy all-ok fleet, a wedged agent, budget-paused suppression, S3/S4
//     signals, and summary.worst aggregation.
//  2. route handler tryHandleFleet with an injected identity -- happy 200 and the
//     FAIL-CLOSED auth path (no scope / no identity -> 403).
// The through-web.ts auth-gate integration (401 for no bearer) lives in the
// sibling fleet-health-gate.test.ts per the P0 red-team lesson.

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { Readable } from 'node:stream'
import { rmSync } from 'node:fs'
import { initDatabase } from '../db.js'
import {
  buildFleetHealthSnapshot,
  overdueUnackedInbox,
  agentInboxWedged,
  OVERDUE_UNACKED_INBOX_THRESHOLD_S,
  type FleetHealthDeps,
} from '../web/fleet-health.js'
import { tryHandleFleet } from '../web/routes/fleet.js'
import { ADMIN_SCOPE } from '../web/agent-token-registry.js'
import type { AgentIdentity } from '../web/agent-token-registry.js'
import type { AgentMessage } from '../db.js'

const NOW = 1_700_000_000  // epoch seconds

// Minimal AgentMessage factory -- only the fields the reproducer reads matter.
function msg(over: Partial<AgentMessage>): AgentMessage {
  return {
    id: 1, from_agent: 'boss', to_agent: 'dave', content: 'x',
    status: 'pending', result: null, created_at: NOW - 1000,
    delivered_at: null, completed_at: null, ack_expected: 0,
    priority: 'normal', in_reply_to: null, delegation_depth: 0,
    delegation_parent_id: null, ack_at: null,
    ...over,
  }
}

// A deps builder with all-healthy defaults; override per test.
function deps(over: Partial<FleetHealthDeps> = {}): FleetHealthDeps {
  return {
    listAgents: () => ['dave', 'thor'],
    isAlive: () => true,
    haltMarkerExists: () => false,
    pipeMuted: () => false,
    recentMessages: () => [],
    now: () => NOW,
    ...over,
  }
}

// ---------------------------------------------------------------------------
// §3 overdue_unacked_inbox reproducer
// ---------------------------------------------------------------------------

describe('overdueUnackedInbox (§3 reproducer)', () => {
  it('counts an old undelivered message to the agent', () => {
    const n = overdueUnackedInbox('dave', [msg({ to_agent: 'dave', delivered_at: null, created_at: NOW - 300 })], NOW)
    expect(n).toBe(1)
  })

  it('ignores a message too young to be overdue', () => {
    const young = NOW - (OVERDUE_UNACKED_INBOX_THRESHOLD_S - 1)
    const n = overdueUnackedInbox('dave', [msg({ to_agent: 'dave', delivered_at: null, created_at: young })], NOW)
    expect(n).toBe(0)
  })

  it('ignores a delivered+non-ack message (nothing pending)', () => {
    const n = overdueUnackedInbox('dave', [msg({ to_agent: 'dave', delivered_at: NOW - 500, ack_expected: 0, status: 'delivered', created_at: NOW - 600 })], NOW)
    expect(n).toBe(0)
  })

  it('counts a delivered-but-ack-pending message (ack_expected, not done)', () => {
    const n = overdueUnackedInbox('dave', [msg({ to_agent: 'dave', delivered_at: NOW - 500, ack_expected: 1, status: 'delivered', created_at: NOW - 600 })], NOW)
    expect(n).toBe(1)
  })

  it('does NOT count an ack-pending message once it is done', () => {
    const n = overdueUnackedInbox('dave', [msg({ to_agent: 'dave', delivered_at: NOW - 500, ack_expected: 1, status: 'done', created_at: NOW - 600 })], NOW)
    expect(n).toBe(0)
  })

  it('excludes a failed (terminal) message -- not a live wedge symptom', () => {
    const n = overdueUnackedInbox('dave', [msg({ to_agent: 'dave', delivered_at: null, status: 'failed', created_at: NOW - 600 })], NOW)
    expect(n).toBe(0)
  })

  it('ignores messages addressed to another agent', () => {
    const n = overdueUnackedInbox('dave', [msg({ to_agent: 'thor', delivered_at: null, created_at: NOW - 600 })], NOW)
    expect(n).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// §3 agent_inbox_wedged reproducer
// ---------------------------------------------------------------------------

describe('agentInboxWedged (§3 reproducer)', () => {
  it('is wedged when alive, not budget_paused, and overdue>0', () => {
    expect(agentInboxWedged(true, false, 2)).toBe(true)
  })
  it('is NOT wedged when budget_paused (paused agent legitimately not reading)', () => {
    expect(agentInboxWedged(true, true, 2)).toBe(false)
  })
  it('is NOT wedged when dead (that is the watchdog/restart domain, not a wedge)', () => {
    expect(agentInboxWedged(false, false, 2)).toBe(false)
  })
  it('is NOT wedged with an empty inbox', () => {
    expect(agentInboxWedged(true, false, 0)).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// buildFleetHealthSnapshot (§4 contract)
// ---------------------------------------------------------------------------

describe('buildFleetHealthSnapshot (§4 contract)', () => {
  it('reports an all-ok fleet (worst=ok, no signals)', () => {
    const snap = buildFleetHealthSnapshot(deps())
    expect(snap.ts).toBe(NOW)
    expect(snap.agents).toHaveLength(2)
    for (const a of snap.agents) {
      expect(a.alive).toBe(true)
      expect(a.wedged).toBe(false)
      expect(a.signals).toEqual([])
    }
    expect(snap.summary).toEqual({ wedged: 0, halted: 0, muted_pipes: 0, worst: 'ok' })
  })

  it('flags a wedged agent (S1+S2) and sets worst=degraded', () => {
    const snap = buildFleetHealthSnapshot(deps({
      recentMessages: () => [msg({ to_agent: 'dave', delivered_at: null, created_at: NOW - 600 })],
    }))
    const dave = snap.agents.find((a) => a.agent === 'dave')!
    expect(dave.wedged).toBe(true)
    expect(dave.overdue_unacked_inbox).toBe(1)
    expect(dave.signals).toEqual(['S1', 'S2'])
    expect(snap.summary.wedged).toBe(1)
    expect(snap.summary.worst).toBe('degraded')
  })

  it('a budget_paused agent with an overdue inbox is NOT wedged (suppression)', () => {
    const snap = buildFleetHealthSnapshot(deps({
      haltMarkerExists: (a) => a === 'dave',
      recentMessages: () => [msg({ to_agent: 'dave', delivered_at: null, created_at: NOW - 600 })],
    }))
    const dave = snap.agents.find((a) => a.agent === 'dave')!
    expect(dave.budget_paused).toBe(true)
    expect(dave.wedged).toBe(false)
    // halted -> S4 present, halt=1; the halt dominates the summary -> down
    expect(dave.halt).toBe(1)
    expect(dave.signals).toContain('S4')
    expect(snap.summary.halted).toBe(1)
    expect(snap.summary.worst).toBe('down')
  })

  it('flags a muted pipe (S3) as degraded', () => {
    const snap = buildFleetHealthSnapshot(deps({ pipeMuted: (a) => a === 'thor' }))
    const thor = snap.agents.find((a) => a.agent === 'thor')!
    expect(thor.signals).toEqual(['S3'])
    expect(snap.summary.muted_pipes).toBe(1)
    expect(snap.summary.worst).toBe('degraded')
  })

  it('worst aggregation: a halt (down) beats a wedge (degraded)', () => {
    const snap = buildFleetHealthSnapshot(deps({
      haltMarkerExists: (a) => a === 'thor',
      pipeMuted: (a) => a === 'dave',
      recentMessages: () => [msg({ to_agent: 'dave', delivered_at: null, created_at: NOW - 600 })],
    }))
    expect(snap.summary.worst).toBe('down')
    expect(snap.summary.wedged).toBe(1)
    expect(snap.summary.halted).toBe(1)
    expect(snap.summary.muted_pipes).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// Route handler: happy path + FAIL-CLOSED auth (identity injected)
// ---------------------------------------------------------------------------

type CallResult = { handled: boolean; status: number; body: any }

async function call(method: string, path: string, identity?: AgentIdentity): Promise<CallResult> {
  const url = new URL('http://x' + path)
  const req = Readable.from([]) as never
  ;(req as any).socket = { remoteAddress: '127.0.0.1' }
  const captured: CallResult = { handled: false, status: 200, body: undefined }
  const res = {
    writeHead(status: number) { captured.status = status; return res },
    end(b?: string) { captured.body = b ? JSON.parse(b) : undefined },
  } as never
  captured.handled = await tryHandleFleet({ req, res, method, path: url.pathname, url, identity } as never)
  return captured
}

describe('GET /api/fleet/health route handler', () => {
  const ADMIN: AgentIdentity = { agentId: 'operator', scopes: [ADMIN_SCOPE], source: 'operator' }
  const AGENT: AgentIdentity = { agentId: 'dave', scopes: [], source: 'agent' }
  const TEST_DB = '/tmp/test-fleet-health-route.db'

  // The happy-path test drives the handler's REAL default deps (listAgentMessages),
  // so it needs an initialized DB; the tmux/file deps default to empty safely.
  beforeAll(() => {
    for (const s of ['', '-wal', '-shm']) rmSync(TEST_DB + s, { force: true })
    initDatabase(TEST_DB)
  })
  afterAll(() => {
    for (const s of ['', '-wal', '-shm']) rmSync(TEST_DB + s, { force: true })
  })

  it('returns 200 + a snapshot for an admin identity', async () => {
    const r = await call('GET', '/api/fleet/health', ADMIN)
    expect(r.handled).toBe(true)
    expect(r.status).toBe(200)
    expect(typeof r.body.ts).toBe('number')
    expect(Array.isArray(r.body.agents)).toBe(true)
    expect(r.body.summary).toBeDefined()
    expect(['ok', 'degraded', 'down']).toContain(r.body.summary.worst)
  })

  it('FAIL-CLOSED: a non-admin agent identity -> 403', async () => {
    const r = await call('GET', '/api/fleet/health', AGENT)
    expect(r.handled).toBe(true)
    expect(r.status).toBe(403)
  })

  it('FAIL-CLOSED: no identity at all (undefined) -> 403, not pass-through', async () => {
    const r = await call('GET', '/api/fleet/health', undefined)
    expect(r.handled).toBe(true)
    expect(r.status).toBe(403)
  })

  it('rejects a non-GET method with 405', async () => {
    const r = await call('POST', '/api/fleet/health', { agentId: 'operator', scopes: [ADMIN_SCOPE], source: 'operator' })
    expect(r.status).toBe(405)
  })

  it('returns false for an unrelated path', async () => {
    const r = await call('GET', '/api/other')
    expect(r.handled).toBe(false)
  })
})
