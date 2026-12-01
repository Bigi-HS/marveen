// MG-SEC4 acceptance test (card mg-sec4-caller-scoped-messages): caller-scoped
// /api/messages GET + PUT ownership.
//
// THE BUGS these fixtures lock down (confirmed live on the deployed server):
//   MAJOR-1  GET /api/messages trusted a self-asserted ?agent= with ZERO caller
//            check -> any per-agent token could read another agent's conversation.
//   MAJOR-2  PUT /api/messages/:id let ANY valid token mark ANY message
//            done/failed -> no recipient-ownership enforcement.
//   MINOR-5  ?from= / ?to= were in VALID_PARAMS but never read -> accepted but
//            unfiltered (a second cross-agent read vector).
//
// The fix derives the caller identity from the bearer token (ctx.identity, set by
// the auth gate) and requires the requested scope / message recipient to equal
// the caller -- UNLESS the caller is admin/operator (the dashboard + fleet-ops
// shared read, e.g. dave reading marveen's conversation via the admin token).
//
// These tests exercise the route handler directly (like messages-guard-persist),
// and add pure-helper coverage for the two decision functions.

import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import { Readable } from 'node:stream'
import { rmSync } from 'node:fs'

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}))

import { initDatabase, createAgentMessage, getAgentMessage } from '../db.js'
import { tryHandleMessages } from '../web/routes/messages.js'
import {
  decideMessageReadScope,
  decideMessageMutation,
} from '../web/agent-identity-binding.js'
import { OPERATOR_AGENT_ID, ADMIN_SCOPE, type AgentIdentity } from '../web/agent-token-registry.js'

const TEST_DB = '/tmp/test-messages-caller-scope.db'

const admin: AgentIdentity = { agentId: OPERATOR_AGENT_ID, scopes: [ADMIN_SCOPE], source: 'operator' }
const agentA: AgentIdentity = { agentId: 'agentA', scopes: ['message:send'], source: 'agent' }
const agentB: AgentIdentity = { agentId: 'agentB', scopes: ['message:send'], source: 'agent' }

beforeEach(() => {
  rmSync(TEST_DB, { force: true })
  initDatabase(TEST_DB)
})
afterAll(() => rmSync(TEST_DB, { force: true }))

// ── route harness ────────────────────────────────────────────────────────────

function run(
  method: 'GET' | 'PUT',
  path: string,
  identity: AgentIdentity,
  opts: { query?: string; body?: unknown } = {},
) {
  const bodyStr = opts.body !== undefined ? JSON.stringify(opts.body) : ''
  const req = Readable.from([Buffer.from(bodyStr)]) as any
  const captured: { status: number; body: any } = { status: 200, body: undefined }
  const res = {
    writeHead(s: number) { captured.status = s; return res },
    end(b?: string) {
      try { captured.body = b ? JSON.parse(b) : undefined }
      catch { captured.body = b }
    },
  } as any
  const url = new URL(`http://x${path}${opts.query ? `?${opts.query}` : ''}`)
  const ctx = { req, res, method, path, url, identity } as any
  return { promise: tryHandleMessages(ctx), captured }
}

// ── MAJOR-1 + MINOR-5: GET caller-scoping ────────────────────────────────────

describe('MG-SEC4 MAJOR-1 -- GET /api/messages caller-scoping', () => {
  it('(a) agentA token requesting ?agent=agentB is 403', async () => {
    const { promise, captured } = run('GET', '/api/messages', agentA, { query: 'agent=agentB' })
    await promise
    expect(captured.status).toBe(403)
    expect(captured.body.error).toMatch(/not authorized/i)
  })

  it('agentA may read its own conversation (?agent=agentA) -> 200', async () => {
    createAgentMessage('agentB', 'agentA', 'hello A', false, 'normal', null, 0, null)
    const { promise, captured } = run('GET', '/api/messages', agentA, { query: 'agent=agentA' })
    await promise
    expect(captured.status).toBe(200)
    expect(Array.isArray(captured.body)).toBe(true)
  })

  it('(c) admin token may read ANY agent (?agent=agentB) -> 200 (fleet-ops shared read exemption)', async () => {
    createAgentMessage('agentA', 'agentB', 'hello B', false, 'normal', null, 0, null)
    const { promise, captured } = run('GET', '/api/messages', admin, { query: 'agent=agentB' })
    await promise
    expect(captured.status).toBe(200)
    expect(Array.isArray(captured.body)).toBe(true)
  })

  it('MINOR-5: ?from=agentB by agentA is also 403 (previously accepted-but-unfiltered)', async () => {
    const { promise, captured } = run('GET', '/api/messages', agentA, { query: 'from=agentB' })
    await promise
    expect(captured.status).toBe(403)
  })

  it('MINOR-5: ?to=agentB by agentA is also 403', async () => {
    const { promise, captured } = run('GET', '/api/messages', agentA, { query: 'to=agentB' })
    await promise
    expect(captured.status).toBe(403)
  })

  it('a non-admin GET with NO target param is pinned to the caller (no global leak)', async () => {
    // Messages addressed to OTHER agents must not appear when agentA asks with no ?agent.
    createAgentMessage('x', 'agentB', 'for B only', false, 'normal', null, 0, null)
    createAgentMessage('x', 'agentA', 'for A', false, 'normal', null, 0, null)
    const { promise, captured } = run('GET', '/api/messages', agentA)
    await promise
    expect(captured.status).toBe(200)
    const peers = new Set(
      (captured.body as any[]).flatMap(m => [m.from_agent, m.to_agent]),
    )
    expect(peers.has('agentA')).toBe(true)
    // agentB's unrelated private message is NOT disclosed to agentA.
    expect((captured.body as any[]).some(m => m.content === 'for B only')).toBe(false)
  })
})

// ── MAJOR-2: PUT ownership ───────────────────────────────────────────────────

describe('MG-SEC4 MAJOR-2 -- PUT /api/messages/:id recipient-ownership', () => {
  it('(b) a non-owner non-admin (agentA) PUT on a message addressed to agentB is 403', async () => {
    const msg = createAgentMessage('x', 'agentB', 'to B', false, 'normal', null, 0, null)
    const { promise, captured } = run('PUT', `/api/messages/${msg.id}`, agentA, { body: { status: 'done' } })
    await promise
    expect(captured.status).toBe(403)
    // and the message status was NOT mutated
    expect(getAgentMessage(msg.id)!.status).toBe('pending')
  })

  it('the recipient (agentB) may mark its own inbound message done -> 200', async () => {
    const msg = createAgentMessage('x', 'agentB', 'to B', false, 'normal', null, 0, null)
    const { promise, captured } = run('PUT', `/api/messages/${msg.id}`, agentB, { body: { status: 'done' } })
    await promise
    expect(captured.status).toBe(200)
    expect(getAgentMessage(msg.id)!.status).toBe('done')
  })

  it('admin may mutate ANY message -> 200', async () => {
    const msg = createAgentMessage('x', 'agentB', 'to B', false, 'normal', null, 0, null)
    const { promise, captured } = run('PUT', `/api/messages/${msg.id}`, admin, { body: { status: 'failed' } })
    await promise
    expect(captured.status).toBe(200)
    expect(getAgentMessage(msg.id)!.status).toBe('failed')
  })

  it('a non-existent id returns 404 (not a 403 that would leak existence)', async () => {
    const { promise, captured } = run('PUT', '/api/messages/999999', agentA, { body: { status: 'done' } })
    await promise
    expect(captured.status).toBe(404)
  })
})

// ── pure decision helpers ────────────────────────────────────────────────────

describe('decideMessageReadScope', () => {
  it('flag OFF: any requested scope allowed (legacy)', () => {
    expect(decideMessageReadScope(agentA, 'agentB', false)).toEqual({ ok: true })
  })
  it('flag ON: own scope allowed', () => {
    expect(decideMessageReadScope(agentA, 'agentA', true)).toEqual({ ok: true })
  })
  it('flag ON: empty scope (own inbox) allowed', () => {
    expect(decideMessageReadScope(agentA, '', true)).toEqual({ ok: true })
    expect(decideMessageReadScope(agentA, undefined, true)).toEqual({ ok: true })
  })
  it('flag ON: cross-agent scope is 403', () => {
    const d = decideMessageReadScope(agentA, 'agentB', true)
    expect(d.ok).toBe(false)
    if (!d.ok) expect(d.status).toBe(403)
  })
  it('flag ON: admin may read any scope', () => {
    expect(decideMessageReadScope(admin, 'agentB', true)).toEqual({ ok: true })
  })
  it('flag ON: a decorated cross-agent id still 403 (sanitizeAgentIdent grammar)', () => {
    const d = decideMessageReadScope(agentA, '@agentB', true)
    expect(d.ok).toBe(false)
  })
})

describe('decideMessageMutation', () => {
  it('flag OFF: always allowed (legacy)', () => {
    expect(decideMessageMutation(agentA, 'agentB', false)).toEqual({ ok: true })
  })
  it('flag ON: recipient may mutate', () => {
    expect(decideMessageMutation(agentB, 'agentB', true)).toEqual({ ok: true })
  })
  it('flag ON: non-recipient is 403', () => {
    const d = decideMessageMutation(agentA, 'agentB', true)
    expect(d.ok).toBe(false)
    if (!d.ok) expect(d.status).toBe(403)
  })
  it('flag ON: admin may mutate any recipient', () => {
    expect(decideMessageMutation(admin, 'agentB', true)).toEqual({ ok: true })
  })
})
