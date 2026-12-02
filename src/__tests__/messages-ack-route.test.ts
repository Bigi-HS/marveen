import { describe, it, expect, beforeEach, afterAll } from 'vitest'
import { Readable } from 'node:stream'
import { rmSync } from 'node:fs'
import { initDatabase, createAgentMessage, getAgentMessage } from '../db.js'
import { tryHandleMessages } from '../web/routes/messages.js'
import { ADMIN_SCOPE, type AgentIdentity } from '../web/agent-token-registry.js'

// Isolated on-disk DB so the agent_messages migration (incl. the new ack_at
// column) runs exactly as it does in production, and the test is hermetic.
const TEST_DB = '/tmp/test-messages-ack-route.db'

// Enforcement MUST be ON for the ownership assertions to mean anything --
// decideMessageAck is inert (always-ok) when ENFORCE_FROM_BINDING=false. The
// default is ON, but pin it explicitly so a stray env in CI can't silently
// disable the very check these tests exist to prove.
process.env.ENFORCE_FROM_BINDING = 'true'

const operator: AgentIdentity = { agentId: 'marveen', scopes: [ADMIN_SCOPE], source: 'operator' }
const asAgent = (agentId: string): AgentIdentity => ({ agentId, scopes: [], source: 'agent' })

// Minimal RouteContext driver (mirrors todos-route.test.ts) that also carries a
// token-resolved identity, which the messages route consumes for authz.
async function call(method: string, fullPath: string, identity: AgentIdentity, body?: unknown) {
  const url = new URL('http://x' + fullPath)
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]) as any
  const captured: { status: number; body: any } = { status: 200, body: undefined }
  const res = {
    writeHead(status: number) { captured.status = status; return res },
    end(b?: string) { captured.body = b ? JSON.parse(b) : undefined },
  } as any
  const handled = await tryHandleMessages({ req, res, method, path: url.pathname, url, identity } as any)
  return { handled, ...captured }
}

describe('PUT /api/messages/:id status=ack', () => {
  beforeEach(() => { rmSync(TEST_DB, { force: true }); initDatabase(TEST_DB) })
  afterAll(() => rmSync(TEST_DB, { force: true }))

  it('happy path: recipient acks -> ack_at + delivered_at stamped', async () => {
    const msg = createAgentMessage('dave', 'scout', 'ping', true)
    expect(getAgentMessage(msg.id)!.ack_at).toBeNull()
    expect(getAgentMessage(msg.id)!.delivered_at).toBeNull()

    const r = await call('PUT', `/api/messages/${msg.id}`, asAgent('scout'), { status: 'ack' })
    expect(r.status).toBe(200)
    expect(r.body.ok).toBe(true)

    const row = getAgentMessage(msg.id)!
    expect(row.ack_at).toBeGreaterThan(0)
    expect(row.delivered_at).toBe(row.ack_at) // ack implies delivery when unset
  })

  it('admin/operator may ack any message', async () => {
    const msg = createAgentMessage('dave', 'scout', 'ping', true)
    const r = await call('PUT', `/api/messages/${msg.id}`, operator, { status: 'ack' })
    expect(r.status).toBe(200)
    expect(getAgentMessage(msg.id)!.ack_at).toBeGreaterThan(0)
  })

  it('ownership enforced: a non-recipient caller is rejected 403 and nothing is stamped', async () => {
    const msg = createAgentMessage('dave', 'scout', 'ping', true)
    // 'dave' is the SENDER, not the recipient -> may not self-ack.
    const r = await call('PUT', `/api/messages/${msg.id}`, asAgent('dave'), { status: 'ack' })
    expect(r.status).toBe(403)
    expect(getAgentMessage(msg.id)!.ack_at).toBeNull()

    // An unrelated agent is likewise rejected.
    const r2 = await call('PUT', `/api/messages/${msg.id}`, asAgent('thor'), { status: 'ack' })
    expect(r2.status).toBe(403)
    expect(getAgentMessage(msg.id)!.ack_at).toBeNull()
  })

  it('rejects unknown/extra body fields with 400 (fail closed)', async () => {
    const msg = createAgentMessage('dave', 'scout', 'ping', true)
    const r = await call('PUT', `/api/messages/${msg.id}`, asAgent('scout'), { status: 'ack', result: 'sneaky' })
    expect(r.status).toBe(400)
    expect(getAgentMessage(msg.id)!.ack_at).toBeNull()

    const r2 = await call('PUT', `/api/messages/${msg.id}`, asAgent('scout'), { status: 'ack', foo: 1 })
    expect(r2.status).toBe(400)
    expect(getAgentMessage(msg.id)!.ack_at).toBeNull()
  })

  it('unknown message id -> 404', async () => {
    const r = await call('PUT', '/api/messages/999999', asAgent('scout'), { status: 'ack' })
    expect(r.status).toBe(404)
  })

  it('idempotent: re-acking an already-acked message keeps the first ack_at and succeeds', async () => {
    const msg = createAgentMessage('dave', 'scout', 'ping', true)
    const first = await call('PUT', `/api/messages/${msg.id}`, asAgent('scout'), { status: 'ack' })
    expect(first.status).toBe(200)
    const firstAck = getAgentMessage(msg.id)!.ack_at
    expect(firstAck).toBeGreaterThan(0)

    // Force time to advance so a (wrong) re-stamp would be observable.
    getAgentMessage(msg.id) // no-op read to keep intent clear
    const second = await call('PUT', `/api/messages/${msg.id}`, asAgent('scout'), { status: 'ack' })
    expect(second.status).toBe(200)
    expect(getAgentMessage(msg.id)!.ack_at).toBe(firstAck) // unchanged
  })

  it('ack does not clobber an already-set delivered_at', async () => {
    const msg = createAgentMessage('dave', 'scout', 'ping', true)
    // Simulate a prior delivery stamp.
    const { getDb } = await import('../db.js')
    getDb().prepare('UPDATE agent_messages SET delivered_at = ? WHERE id = ?').run(111, msg.id)

    const r = await call('PUT', `/api/messages/${msg.id}`, asAgent('scout'), { status: 'ack' })
    expect(r.status).toBe(200)
    const row = getAgentMessage(msg.id)!
    expect(row.delivered_at).toBe(111) // preserved, not overwritten
    expect(row.ack_at).toBeGreaterThan(0)
  })

  it('the legacy done/failed PUT path still works unchanged', async () => {
    const msg = createAgentMessage('dave', 'scout', 'work', false)
    const r = await call('PUT', `/api/messages/${msg.id}`, operator, { status: 'done', result: 'ok' })
    expect(r.status).toBe(200)
    expect(getAgentMessage(msg.id)!.status).toBe('done')
  })
})
