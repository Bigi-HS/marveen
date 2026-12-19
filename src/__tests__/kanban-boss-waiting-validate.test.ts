// Write-path validation/normalization of boss_waiting (card 19f15a77).
//
// Bug: PUT /api/kanban/:id passed boss_waiting straight through to updateCard ->
// SQL bind. A JSON bool like {"boss_waiting": true} cannot bind in better-sqlite3
// -> uncaught TypeError -> HTTP 500. It should persist int 1/0, or 400-reject a
// non-bool/non-int value (reject-before-write), mirroring the parked_until pattern.
//
// Fix: a coerceBossWaiting() helper + InvalidBossWaitingError, applied in the PUT
// handler after the parked_until block and before updateCard. Accepts boolean
// true/false -> 1/0 and the integers 1/0 unchanged; rejects everything else with
// HTTP 400 (never a 500, never a silent persist).

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest'
import { seedTestAgents } from './_fk-test-agents.js'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { initNoaDb, getNoaDb } from '../noa-memory.js'
import { createCard, configureKanban, invalidateColumnsCache } from '../noa-kanban.js'
import { tryHandleKanban, coerceBossWaiting, InvalidBossWaitingError } from '../web/routes/kanban.js'
import type { RouteContext } from '../web/routes/types.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'

const __dirname = dirname(fileURLToPath(import.meta.url))
const SCHEMA_SQL = readFileSync(join(__dirname, '..', '..', 'scripts', 'schema-noa.sql'), 'utf8')

beforeAll(() => {
  process.env.NODE_ENV = 'test'
  initNoaDb(':memory:')
  getNoaDb().exec(SCHEMA_SQL)
  seedTestAgents(getNoaDb())
  configureKanban({ isRunning: () => false, agentNames: [] })
})

function wipe(): void {
  const db = getNoaDb()
  db.prepare('DELETE FROM kanban_comments').run()
  db.prepare('DELETE FROM kanban_cards').run()
  db.prepare("DELETE FROM board_columns WHERE id NOT IN ('planned','in_progress','waiting','done','icebox')").run()
  invalidateColumnsCache()
}
beforeEach(wipe)
afterEach(wipe)

// ---------------------------------------------------------------------------
// Minimal HTTP mock -- enough for tryHandleKanban (mirrors kanban-parked-until)
// ---------------------------------------------------------------------------

function makeCtx(method: 'POST' | 'PUT', path: string, body: Record<string, unknown>): { ctx: RouteContext; captured: { status: number; body: string } } {
  const bodyStr = JSON.stringify(body)
  const captured = { status: 200, body: '' }

  const req = Object.assign(Readable.from([Buffer.from(bodyStr)]), {
    method,
    headers: { 'content-length': String(Buffer.byteLength(bodyStr)) },
  }) as unknown as IncomingMessage

  const res = {
    writeHead(status: number) { captured.status = status },
    end(data: string) { captured.body = data },
  } as unknown as ServerResponse

  const url = new URL(`http://localhost${path}`)
  const ctx: RouteContext = { req, res, path, method, url, identity: null as never }
  return { ctx, captured }
}

function readBossWaiting(id: string): unknown {
  const row = getNoaDb().prepare('SELECT boss_waiting FROM kanban_cards WHERE id = ?').get(id) as { boss_waiting: unknown }
  return row.boss_waiting
}

// ===========================================================================
// Pure helper (coerceBossWaiting)
// ===========================================================================

describe('coerceBossWaiting (card 19f15a77)', () => {
  it('coerces boolean true/false to int 1/0', () => {
    expect(coerceBossWaiting(true)).toBe(1)
    expect(coerceBossWaiting(false)).toBe(0)
  })

  it('passes the integers 1/0 through unchanged', () => {
    expect(coerceBossWaiting(1)).toBe(1)
    expect(coerceBossWaiting(0)).toBe(0)
  })

  it('returns undefined for undefined (field absent)', () => {
    expect(coerceBossWaiting(undefined)).toBeUndefined()
  })

  it('throws on a non-0/1 number', () => {
    expect(() => coerceBossWaiting(2)).toThrow(InvalidBossWaitingError)
    expect(() => coerceBossWaiting(-1)).toThrow(InvalidBossWaitingError)
    expect(() => coerceBossWaiting(0.5)).toThrow(InvalidBossWaitingError)
  })

  it('throws on a string, null, object, or array', () => {
    expect(() => coerceBossWaiting('yes')).toThrow(InvalidBossWaitingError)
    expect(() => coerceBossWaiting('1')).toThrow(InvalidBossWaitingError)
    expect(() => coerceBossWaiting(null)).toThrow(InvalidBossWaitingError)
    expect(() => coerceBossWaiting({})).toThrow(InvalidBossWaitingError)
    expect(() => coerceBossWaiting([])).toThrow(InvalidBossWaitingError)
  })
})

// ===========================================================================
// PUT /api/kanban/:id (update) -- boss_waiting persistence + rejection
// ===========================================================================

describe('PUT /api/kanban/:id -- boss_waiting normalization (card 19f15a77)', () => {
  it('persists boolean true as integer 1', async () => {
    const card = createCard({ id: 'bw01', title: 'T', status: 'planned', priority: 'normal', project: 'ENG' })
    const { ctx, captured } = makeCtx('PUT', `/api/kanban/${card.id}`, { boss_waiting: true })
    await tryHandleKanban(ctx)
    expect(captured.status).toBe(200)
    const stored = readBossWaiting(card.id)
    expect(stored).toBe(1)
    expect(typeof stored).toBe('number')
  })

  it('persists boolean false as integer 0', async () => {
    const card = createCard({ id: 'bw02', title: 'T', status: 'planned', priority: 'normal', project: 'ENG' })
    // Seed boss_waiting=1 first so clearing to false is observable.
    getNoaDb().prepare('UPDATE kanban_cards SET boss_waiting=1 WHERE id=?').run(card.id)
    const { ctx, captured } = makeCtx('PUT', `/api/kanban/${card.id}`, { boss_waiting: false })
    await tryHandleKanban(ctx)
    expect(captured.status).toBe(200)
    expect(readBossWaiting(card.id)).toBe(0)
  })

  it('persists the integer 1 unchanged', async () => {
    const card = createCard({ id: 'bw03', title: 'T', status: 'planned', priority: 'normal', project: 'ENG' })
    const { ctx, captured } = makeCtx('PUT', `/api/kanban/${card.id}`, { boss_waiting: 1 })
    await tryHandleKanban(ctx)
    expect(captured.status).toBe(200)
    expect(readBossWaiting(card.id)).toBe(1)
  })

  it('persists the integer 0 unchanged', async () => {
    const card = createCard({ id: 'bw04', title: 'T', status: 'planned', priority: 'normal', project: 'ENG' })
    getNoaDb().prepare('UPDATE kanban_cards SET boss_waiting=1 WHERE id=?').run(card.id)
    const { ctx, captured } = makeCtx('PUT', `/api/kanban/${card.id}`, { boss_waiting: 0 })
    await tryHandleKanban(ctx)
    expect(captured.status).toBe(200)
    expect(readBossWaiting(card.id)).toBe(0)
  })

  it('rejects a string value with 400 (not 500) and does not mutate the card', async () => {
    const card = createCard({ id: 'bw05', title: 'T', status: 'planned', priority: 'normal', project: 'ENG' })
    const { ctx, captured } = makeCtx('PUT', `/api/kanban/${card.id}`, { boss_waiting: 'yes' })
    await tryHandleKanban(ctx)
    expect(captured.status).toBe(400)
    expect(JSON.parse(captured.body).error).toMatch(/boss_waiting/)
    expect(readBossWaiting(card.id)).toBe(0)
  })

  it('rejects a non-0/1 number with 400 (not 500) and does not mutate the card', async () => {
    const card = createCard({ id: 'bw06', title: 'T', status: 'planned', priority: 'normal', project: 'ENG' })
    const { ctx, captured } = makeCtx('PUT', `/api/kanban/${card.id}`, { boss_waiting: 2 })
    await tryHandleKanban(ctx)
    expect(captured.status).toBe(400)
    expect(JSON.parse(captured.body).error).toMatch(/boss_waiting/)
    expect(readBossWaiting(card.id)).toBe(0)
  })

  it('leaves boss_waiting untouched when the field is absent from the PUT body', async () => {
    const card = createCard({ id: 'bw07', title: 'T', status: 'planned', priority: 'normal', project: 'ENG' })
    getNoaDb().prepare('UPDATE kanban_cards SET boss_waiting=1 WHERE id=?').run(card.id)
    const { ctx, captured } = makeCtx('PUT', `/api/kanban/${card.id}`, { title: 'Renamed' })
    await tryHandleKanban(ctx)
    expect(captured.status).toBe(200)
    expect(readBossWaiting(card.id)).toBe(1)
  })
})
