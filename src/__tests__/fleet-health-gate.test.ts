// GET /api/fleet/health auth-gate integration test (card 1153683c).
//
// Drives the request THROUGH the REAL web.ts auth-gate region over a real HTTP
// socket -- NOT the route handler in isolation. It composes the exact production
// primitives (isPublicApiPath -> resolveRequestIdentity -> tryHandleFleet), so it
// proves the endpoint is reachable behind the global bearer gate AND restricted
// to admin/operator scope. An isolated handler test is false security (the P0
// red-team lesson): it can pass while the route is unreachable or reachable
// without auth in the real dispatch. We do NOT boot startWebServer (it spins up
// monitors); instead we re-create ONLY the auth-gate region using the SAME
// functions, which is the unit under test here.

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import http from 'node:http'
import { rmSync } from 'node:fs'
import { initDatabase, getDb } from '../db.js'
import { isPublicApiPath } from '../web/public-paths.js'
import { resolveRequestIdentity } from '../web/agent-identity-binding.js'
import { mintAgentToken } from '../web/agent-token-registry.js'
import { tryHandleFleet } from '../web/routes/fleet.js'
import type { AgentIdentity } from '../web/agent-token-registry.js'

const TEST_DB = '/tmp/test-fleet-health-gate.db'
const SHARED_TOKEN = 'a'.repeat(64)  // the operator/admin shared dashboard token

function cleanDb() {
  for (const s of ['', '-wal', '-shm']) rmSync(TEST_DB + s, { force: true })
}

function extractBearer(authHeader: string | undefined): string {
  if (!authHeader) return ''
  const m = /^Bearer\s+(.+)$/.exec(authHeader)
  return m ? m[1] : ''
}

// Faithful re-creation of the web.ts /api/* auth-gate region using the REAL
// production functions, then dispatch to tryHandleFleet exactly as web.ts does.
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

    const routeCtx = { req, res, path, method, url, identity } as never
    if (await tryHandleFleet(routeCtx)) return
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
  opts: { headers?: Record<string, string> } = {},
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

describe('GET /api/fleet/health auth gate (through web.ts gate region)', () => {
  it('(a) no bearer -> 401 (gated, not public)', async () => {
    const r = await req('GET', '/api/fleet/health')
    expect(r.status).toBe(401)
  })

  it('(a2) wrong bearer -> 401', async () => {
    const r = await req('GET', '/api/fleet/health', { headers: { Authorization: 'Bearer nope' } })
    expect(r.status).toBe(401)
  })

  it('(c) valid NON-admin agent token -> 403 (scope enforced, fail-closed)', async () => {
    const r = await req('GET', '/api/fleet/health', { headers: { Authorization: `Bearer ${agentToken}` } })
    expect(r.status).toBe(403)
  })

  it('(b) valid admin/operator bearer -> 200 + the §4 snapshot shape', async () => {
    const r = await req('GET', '/api/fleet/health', { headers: { Authorization: `Bearer ${SHARED_TOKEN}` } })
    expect(r.status).toBe(200)
    expect(typeof r.body.ts).toBe('number')
    expect(Array.isArray(r.body.agents)).toBe(true)
    expect(r.body.summary).toBeDefined()
    expect(['ok', 'degraded', 'down']).toContain(r.body.summary.worst)
  })

  it('is NOT in the public-paths allowlist (defense-in-depth assertion)', () => {
    expect(isPublicApiPath('/api/fleet/health', 'GET')).toBe(false)
  })
})
