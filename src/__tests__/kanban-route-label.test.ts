/**
 * Card d24f63f0 (Boss TG7471): GET /api/kanban must carry a DERIVED, display-only
 * `label` of the form `<PROJECT>-<id>` on every card row. The label is computed
 * from the already-stored `project` + `id` (deriveCardLabel) -- it is NOT a stored
 * column, so no migration and no truncation. An empty/missing project falls back
 * to `UNSORTED-<id>`.
 *
 * Mirrors the kanban-route-default-filter harness (minimal RouteContext driver).
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest'
import { seedTestAgents } from './_fk-test-agents.js'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Readable } from 'node:stream'
import { initNoaDb, getNoaDb } from '../noa-memory.js'
import { createCard, configureKanban, invalidateColumnsCache } from '../noa-kanban.js'
import { tryHandleKanban } from '../web/routes/kanban.js'
import type { RouteContext } from '../web/routes/types.js'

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

interface LabeledCard { id: string; title: string; project: string | null; label: string }

async function getKanban(queryString = ''): Promise<{ status: number; body: LabeledCard[] }> {
  const fullPath = '/api/kanban' + (queryString ? '?' + queryString : '')
  const url = new URL('http://localhost' + fullPath)
  const req = Readable.from([]) as any
  const captured = { status: 200, body: [] as LabeledCard[] }
  const res = {
    writeHead(s: number) { captured.status = s; return res },
    end(b?: string) { if (b) captured.body = JSON.parse(b) },
  } as any
  const ctx: RouteContext = {
    req,
    res,
    method: 'GET',
    path: url.pathname,
    url,
    identity: { agentId: 'test', scopes: [] } as any,
  }
  await tryHandleKanban(ctx)
  return captured
}

describe('d24f63f0: GET /api/kanban carries a derived <PROJECT>-<id> label', () => {
  it('attaches label=<PROJECT>-<id> for a carded card', async () => {
    const c = createCard({ title: 'Labeled', status: 'planned', project: 'DASH', suppressIntake: true })
    const { body } = await getKanban()
    const row = body.find((r) => r.id === c.id)
    expect(row?.label).toBe(`DASH-${c.id}`)
  })

  it('falls back to UNSORTED-<id> when the card has no project', async () => {
    const c = createCard({ title: 'No project', status: 'planned', suppressIntake: true })
    const { body } = await getKanban()
    const row = body.find((r) => r.id === c.id)
    expect(row?.label).toBe(`UNSORTED-${c.id}`)
  })

  it('preserves the full id in the label (no truncation)', async () => {
    const c = createCard({ title: 'Full id', status: 'planned', project: 'ENG', suppressIntake: true })
    const { body } = await getKanban()
    const row = body.find((r) => r.id === c.id)
    // The id segment after the prefix must equal the stored id exactly.
    expect(row?.label).toBe(`ENG-${c.id}`)
    expect(row?.label.slice('ENG-'.length)).toBe(c.id)
  })

  it('keeps the existing fields intact alongside the new label', async () => {
    const c = createCard({ title: 'Intact', status: 'planned', project: 'OPS', suppressIntake: true })
    const { body } = await getKanban()
    const row = body.find((r) => r.id === c.id) as LabeledCard & { code: string | null }
    expect(row.title).toBe('Intact')
    expect(row.project).toBe('OPS')
    // label is additive and distinct from the PREFIX-NNN code
    expect(row.label).toBe(`OPS-${c.id}`)
    expect(row.code).toBe('OPS-001')
  })
})
