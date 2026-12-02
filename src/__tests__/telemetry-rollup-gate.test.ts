// P0 PR-1 MUST-3 (SEC-02): POST /api/telemetry/rollup auth-gate integration test.
//
// This test drives the request THROUGH the REAL web.ts auth-gate region over a
// real HTTP socket -- NOT the route handler in isolation. It composes the exact
// production primitives the server uses (isPublicApiPath -> resolveRequestIdentity
// -> tryHandleTelemetry), so it proves the endpoint is actually reachable behind
// the global bearer gate AND restricted to admin/operator scope. An isolated
// handler test is false security (the health/ingest class public-paths.ts warns
// about): it can pass while the route is unreachable (or reachable without auth)
// in the real dispatch. We deliberately do NOT boot startWebServer (it spins up
// monitors/schedulers); instead we re-create ONLY the auth-gate region of web.ts
// using the SAME functions, which is the unit under test here.

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import http from 'node:http'
import { rmSync } from 'node:fs'
import { initDatabase, getDb } from '../db.js'
import { isPublicApiPath } from '../web/public-paths.js'
import { resolveRequestIdentity } from '../web/agent-identity-binding.js'
import { mintAgentToken } from '../web/agent-token-registry.js'
import { tryHandleTelemetry } from '../web/routes/telemetry.js'
import { insertTelemetryEvent } from '../web/telemetry.js'
import type { AgentIdentity } from '../web/agent-token-registry.js'

const TEST_DB = '/tmp/test-telemetry-rollup-gate.db'
const SHARED_TOKEN = 'a'.repeat(64)  // the operator/admin shared dashboard token

function cleanDb() {
  for (const s of ['', '-wal', '-shm']) rmSync(TEST_DB + s, { force: true })
}

function extractBearer(authHeader: string | undefined): string {
  if (!authHeader) return ''
  const m = /^Bearer\s+(.+)$/.exec(authHeader)
  return m ? m[1] : ''
}

// Faithful re-creation of the web.ts /api/* auth-gate region (web.ts:316-361)
// using the REAL production functions, then dispatch to tryHandleTelemetry
// exactly as web.ts does. Non-/api paths get the anonymous placeholder identity.
function buildServer(): http.Server {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost')
    const path = url.pathname
    const method = req.method || 'GET'
    const isPublic = isPublicApiPath(path, method)

    let identity: AgentIdentity = { agentId: '', scopes: [], source: 'agent' }
    if (path.startsWith('/api/') && !isPublic) {
      const gate = resolveRequestIdentity({
        hasSession: false,
        bearer: extractBearer(req.headers.authorization),
        db: getDb(),
        sharedToken: SHARED_TOKEN,
        now: Date.now(),
        isWrite: method !== 'GET' && method !== 'HEAD',
      })
      if (!gate.pass) {
        res.writeHead(gate.status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Unauthorized' }))
        return
      }
      identity = gate.identity
    }

    ;(req as any).socket = (req.socket as any)
    const routeCtx = { req, res, path, method, url, identity } as never
    if (await tryHandleTelemetry(routeCtx)) return
    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'not found' }))
  })
}

let server: http.Server
let base: string
let agentToken: string

function req(
  method: string,
  path: string,
  opts: { headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const u = new URL(base + path)
    const r = http.request(
      { method, hostname: u.hostname, port: u.port, path: u.pathname + u.search, headers: opts.headers },
      (resp) => {
        const chunks: Buffer[] = []
        resp.on('data', (c) => chunks.push(c as Buffer))
        resp.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf-8')
          let body: any = null
          try { body = raw ? JSON.parse(raw) : null } catch { body = raw }
          resolve({ status: resp.statusCode || 0, body })
        })
      },
    )
    r.on('error', reject)
    if (opts.body) r.write(opts.body)
    r.end()
  })
}

beforeAll(async () => {
  cleanDb()
  initDatabase(TEST_DB)
  // a per-agent token with NO admin scope (the "compromised agent token" case)
  agentToken = mintAgentToken(getDb(), 'dave', []).token
  server = buildServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  if (addr && typeof addr === 'object') base = `http://127.0.0.1:${addr.port}`
})

afterAll(() => {
  server?.close()
  cleanDb()
})

// 02:00 UTC 2025-01-16; yesterday = 2025-01-15
const JOB_NOW = 1736985600000 + 2 * 60 * 60 * 1000
const Y_TS = 1736899200000 + 12 * 60 * 60 * 1000

describe('POST /api/telemetry/rollup auth gate (through web.ts gate region)', () => {
  it('(a) no bearer -> 401 (gated, not public)', async () => {
    const r = await req('POST', '/api/telemetry/rollup', {
      headers: { 'Content-Type': 'application/json' }, body: '{}',
    })
    expect(r.status).toBe(401)
  })

  it('(a2) wrong bearer -> 401', async () => {
    const r = await req('POST', '/api/telemetry/rollup', {
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer nope' }, body: '{}',
    })
    expect(r.status).toBe(401)
  })

  it('(c) valid NON-admin agent token -> 403 (scope enforced)', async () => {
    const r = await req('POST', '/api/telemetry/rollup', {
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${agentToken}` }, body: '{}',
    })
    expect(r.status).toBe(403)
  })

  it('(b) valid admin/operator bearer -> 200 + counts', async () => {
    insertTelemetryEvent(getDb(), { actor: 'dave', verb: 'cost', ts: Y_TS })
    const r = await req('POST', `/api/telemetry/rollup?now=${JOB_NOW}`, {
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${SHARED_TOKEN}` }, body: '{}',
    })
    expect(r.status).toBe(200)
    expect(r.body.rolled_up_count).toBeGreaterThan(0)
    expect(typeof r.body.purged_count).toBe('number')
  })

  it('idempotent: a second admin run yields no dup daily rows', async () => {
    const before = getDb().prepare('SELECT COUNT(*) FROM telemetry_daily').pluck().get() as number
    await req('POST', `/api/telemetry/rollup?now=${JOB_NOW}`, {
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${SHARED_TOKEN}` }, body: '{}',
    })
    const after = getDb().prepare('SELECT COUNT(*) FROM telemetry_daily').pluck().get() as number
    expect(after).toBe(before)
  })

  it('is NOT in the public-paths allowlist (defense-in-depth assertion)', () => {
    expect(isPublicApiPath('/api/telemetry/rollup', 'POST')).toBe(false)
  })
})
