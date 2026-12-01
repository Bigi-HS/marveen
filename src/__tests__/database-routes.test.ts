// Read-only Database view backend routes (card 38e9a505).
//   - buildSchema introspects the live DB grouped by subsystem
//   - GET /api/database/query returns last-N rows with PII masking, and rejects
//     any table name that is not a real table (no arbitrary SQL surface).

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { Readable } from 'node:stream'
import { openNoaDb } from '../noa-db.js'

// getNoaDb() in the route handlers resolves through this module; point it at our
// in-memory fixture so the routes read a controlled schema.
let fixtureDb: Database.Database

vi.mock('../noa-db.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../noa-db.js')>()
  return {
    ...actual,
    getNoaDb: () => fixtureDb,
  }
})

import { buildSchema, tryHandleDatabaseSchema } from '../web/routes/database-schema.js'
import { tryHandleDatabaseQuery } from '../web/routes/database-query.js'
import type { RouteContext } from '../web/routes/types.js'
import type { AgentIdentity } from '../web/agent-token-registry.js'

const IDENTITY = { agentId: null, scopes: [] } as unknown as AgentIdentity

function mkCtx(rawUrl: string, method = 'GET'): { ctx: RouteContext; body: () => unknown; status: () => number } {
  const url = new URL(`http://localhost:3420${rawUrl}`)
  let captured: unknown
  let statusCode = 200
  const res = {
    writeHead: (code: number) => {
      statusCode = code
    },
    end: (data?: string) => {
      captured = data ? JSON.parse(data) : undefined
    },
  } as unknown as RouteContext['res']
  const req = new Readable() as unknown as RouteContext['req']
  return {
    ctx: { req, res, path: url.pathname, method, url, identity: IDENTITY },
    body: () => captured,
    status: () => statusCode,
  }
}

beforeEach(() => {
  fixtureDb = openNoaDb(':memory:')
  fixtureDb.exec(`
    CREATE TABLE memories (
      id INTEGER PRIMARY KEY,
      agent_id TEXT NOT NULL,
      content TEXT,
      embedding BLOB
    );
    CREATE INDEX idx_mem_agent ON memories(agent_id);
    CREATE TABLE kanban_cards (
      id INTEGER PRIMARY KEY,
      title TEXT,
      parent_id INTEGER,
      FOREIGN KEY (parent_id) REFERENCES kanban_cards(id)
    );
    CREATE TABLE agent_tokens (
      id INTEGER PRIMARY KEY,
      token_sha256 TEXT
    );
    INSERT INTO memories (id, agent_id, content, embedding) VALUES
      (1, 'noa', '${'x'.repeat(120)}', NULL),
      (2, 'dave', 'short note', NULL);
    INSERT INTO kanban_cards (id, title, parent_id) VALUES (1, 'root', NULL);
    INSERT INTO agent_tokens (id, token_sha256) VALUES (1, 'deadbeef-secret-hash');
  `)
})

afterEach(() => {
  fixtureDb.close()
})

describe('buildSchema (card 38e9a505)', () => {
  it('groups tables into subsystems with row counts, columns, fks and indexes', () => {
    const schema = buildSchema(fixtureDb)
    expect(schema.tableCount).toBe(3)
    const mem = schema.subsystems.flatMap((s) => s.tables).find((t) => t.name === 'memories')
    expect(mem?.rowCount).toBe(2)
    expect(mem?.pks).toEqual(['id'])
    expect(mem?.indexes.some((i) => i.name === 'idx_mem_agent')).toBe(true)

    const kanban = schema.subsystems.flatMap((s) => s.tables).find((t) => t.name === 'kanban_cards')
    expect(kanban?.fks[0]).toMatchObject({ column: 'parent_id', refTable: 'kanban_cards', refColumn: 'id' })

    // memories lands in the Memória subsystem; kanban in Kanban.
    const memSub = schema.subsystems.find((s) => s.tables.some((t) => t.name === 'memories'))
    expect(memSub?.name).toBe('Memória')
  })
})

describe('GET /api/database/schema', () => {
  it('serves the schema payload', async () => {
    const { ctx, body } = mkCtx('/api/database/schema')
    expect(await tryHandleDatabaseSchema(ctx)).toBe(true)
    expect((body() as { tableCount: number }).tableCount).toBe(3)
  })
})

describe('GET /api/database/query', () => {
  it('rejects a missing table param with 400', async () => {
    const { ctx, status } = mkCtx('/api/database/query')
    expect(await tryHandleDatabaseQuery(ctx)).toBe(true)
    expect(status()).toBe(400)
  })

  it('rejects an unknown / injected table name with 400 (no arbitrary SQL)', async () => {
    const { ctx, status } = mkCtx('/api/database/query?table=sqlite_master')
    await tryHandleDatabaseQuery(ctx)
    expect(status()).toBe(400)

    const inj = mkCtx("/api/database/query?table=memories;DROP TABLE memories")
    await tryHandleDatabaseQuery(inj.ctx)
    expect(inj.status()).toBe(400)
  })

  it('masks memories.content to a truncated preview', async () => {
    const { ctx, body } = mkCtx('/api/database/query?table=memories&limit=10')
    await tryHandleDatabaseQuery(ctx)
    const resp = body() as { rows: Array<Record<string, unknown>>; maskedColumns: string[] }
    expect(resp.maskedColumns).toContain('content')
    const long = resp.rows.find((r) => r.id === 1)!
    // the 120-char row is truncated to a 50-char head + the [CONTENT] marker,
    // so far less than the original 120 chars leaks.
    expect(String(long.content).length).toBeLessThan(120)
    expect(String(long.content)).toContain('[CONTENT]')
    expect(String(long.content).startsWith('x'.repeat(50))).toBe(true)
  })

  it('redacts agent_tokens.token_sha256', async () => {
    const { ctx, body } = mkCtx('/api/database/query?table=agent_tokens')
    await tryHandleDatabaseQuery(ctx)
    const resp = body() as { rows: Array<Record<string, unknown>>; maskedColumns: string[] }
    expect(resp.maskedColumns).toContain('token_sha256')
    expect(resp.rows[0].token_sha256).toBe('[REDACTED]')
  })

  it('returns newest rows first and respects the limit', async () => {
    const { ctx, body } = mkCtx('/api/database/query?table=memories&limit=1')
    await tryHandleDatabaseQuery(ctx)
    const resp = body() as { rowCount: number; rows: Array<Record<string, unknown>> }
    expect(resp.rowCount).toBe(1)
    expect(resp.rows[0].id).toBe(2) // rowid DESC -> newest
  })
})
