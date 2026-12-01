import { describe, it, expect } from 'vitest'
import {
  buildBrainGraph,
  freshnessWeight,
  memoryLabel,
  extractHexRefs,
  getBrainGraph,
  AGENT_CAP,
  MEMORY_CAP,
  CARD_CAP,
  SHARED_FANOUT_CAP,
  MEMORY_WINDOW_SECONDS,
  type AgentRow,
  type MemoryRow,
  type CardRow,
} from './brain-graph.js'
import Database from 'better-sqlite3'

const NOW = 1_700_000_000

function agent(id: string, display = id): AgentRow {
  return { agent_id: id, display }
}
function mem(id: number, agentId: string, category: string, content = `content-${id}`): MemoryRow {
  return { id, agent_id: agentId, category, content, keywords: null, accessed_at: NOW - 100 }
}
function card(
  id: string,
  opts: Partial<CardRow> = {}
): CardRow {
  return {
    id,
    title: opts.title ?? `title-${id}`,
    description: opts.description ?? null,
    status: opts.status ?? 'in_progress',
    priority: opts.priority ?? 'high',
    assignee: opts.assignee ?? null,
  }
}

describe('brain-graph pure helpers', () => {
  it('freshnessWeight is 1 at now and floors at 0.2 at the window edge', () => {
    expect(freshnessWeight(NOW, NOW)).toBe(1)
    expect(freshnessWeight(NOW - MEMORY_WINDOW_SECONDS, NOW)).toBe(0.2)
    // beyond the window still floored, never negative
    expect(freshnessWeight(NOW - MEMORY_WINDOW_SECONDS * 2, NOW)).toBe(0.2)
    // mid-window is between the floor and 1
    const mid = freshnessWeight(NOW - MEMORY_WINDOW_SECONDS / 2, NOW)
    expect(mid).toBeGreaterThan(0.2)
    expect(mid).toBeLessThan(1)
  })

  it('memoryLabel truncates to 50 chars, falls back to keywords then placeholder', () => {
    const long = 'x'.repeat(80)
    expect(memoryLabel(long, null)).toBe('x'.repeat(50) + '...')
    expect(memoryLabel('short', null)).toBe('short')
    expect(memoryLabel('', 'kw-fallback')).toBe('kw-fallback')
    expect(memoryLabel(null, null)).toBe('(empty)')
  })

  it('extractHexRefs finds 8-hex tokens case-insensitively, dedups', () => {
    const refs = extractHexRefs('see 38e9a505 and AB12CD34 and 38e9a505 again')
    expect(refs.has('38e9a505')).toBe(true)
    expect(refs.has('ab12cd34')).toBe(true)
    expect(refs.size).toBe(2)
    expect(extractHexRefs(null).size).toBe(0)
    // a 7-hex or 9-hex token is NOT an 8-hex card ref
    expect(extractHexRefs('1234567 123456789').size).toBe(0)
  })
})

describe('buildBrainGraph assembly', () => {
  it('namespaces node ids so an agent id cannot collide with a card/mem id', () => {
    // An agent whose id text equals a card id must still produce distinct nodes.
    const g = buildBrainGraph([agent('abcd1234')], [], [card('abcd1234')], NOW)
    const ids = g.nodes.map((n) => n.id)
    expect(ids).toContain('agent-abcd1234')
    expect(ids).toContain('card-abcd1234')
    expect(new Set(ids).size).toBe(ids.length) // all unique
  })

  it('draws owns edges agent->memory with a freshness weight', () => {
    const g = buildBrainGraph([agent('noa')], [mem(1, 'noa', 'hot')], [], NOW)
    const owns = g.edges.filter((e) => e.type === 'owns')
    expect(owns).toHaveLength(1)
    expect(owns[0]).toMatchObject({ source: 'agent-noa', target: 'mem-1', type: 'owns' })
    expect(owns[0].weight).toBeGreaterThan(0)
  })

  it('draws assigned edges card->agent only when assignee exists', () => {
    const g = buildBrainGraph(
      [agent('dave')],
      [],
      [card('c1', { assignee: 'dave' }), card('c2', { assignee: null })],
      NOW
    )
    const assigned = g.edges.filter((e) => e.type === 'assigned')
    expect(assigned).toHaveLength(1)
    expect(assigned[0]).toMatchObject({ source: 'card-c1', target: 'agent-dave' })
  })

  it('draws references edges card->card only to a card that is a node', () => {
    const g = buildBrainGraph(
      [],
      [],
      [card('11111111', { description: 'blocked by 22222222 and 99999999' }), card('22222222')],
      NOW
    )
    const refs = g.edges.filter((e) => e.type === 'references')
    // 22222222 is a node -> edge; 99999999 is NOT a node -> no dangling edge
    expect(refs).toHaveLength(1)
    expect(refs[0]).toMatchObject({ source: 'card-11111111', target: 'card-22222222' })
  })

  it('does not draw a self-reference edge', () => {
    const g = buildBrainGraph([], [], [card('aaaaaaaa', { description: 'mentions aaaaaaaa' })], NOW)
    expect(g.edges.filter((e) => e.type === 'references')).toHaveLength(0)
  })

  it('shared-to fan-out is capped at SHARED_FANOUT_CAP agents per shared memory', () => {
    const agents = Array.from({ length: SHARED_FANOUT_CAP + 3 }, (_, i) => agent(`a${i}`))
    const g = buildBrainGraph(agents, [mem(1, 'a0', 'shared')], [], NOW)
    const sharedTo = g.edges.filter((e) => e.type === 'shared-to')
    expect(sharedTo).toHaveLength(SHARED_FANOUT_CAP)
  })

  it('never emits dangling edges to a clipped node', () => {
    // More memories than MEMORY_CAP: the owns edge for a clipped memory must not appear.
    const memories = Array.from({ length: MEMORY_CAP + 5 }, (_, i) => mem(i + 1, 'noa', 'hot'))
    const g = buildBrainGraph([agent('noa')], memories, [], NOW)
    const nodeIds = new Set(g.nodes.map((n) => n.id))
    for (const e of g.edges) {
      expect(nodeIds.has(e.source)).toBe(true)
      expect(nodeIds.has(e.target)).toBe(true)
    }
    expect(g.truncated).toBe(true)
  })

  it('applies per-entity caps and reports truncation', () => {
    const agents = Array.from({ length: AGENT_CAP + 2 }, (_, i) => agent(`a${i}`))
    const cards = Array.from({ length: CARD_CAP + 2 }, (_, i) => card(`c${i}`))
    const g = buildBrainGraph(agents, [], cards, NOW)
    expect(g.stats.agent_count).toBe(AGENT_CAP)
    expect(g.stats.card_count).toBe(CARD_CAP)
    expect(g.truncated).toBe(true)
  })

  it('dedups identical edges', () => {
    // Two card refs to the same target from the same source -> one edge.
    const g = buildBrainGraph(
      [],
      [],
      [card('11111111', { description: '22222222 22222222 22222222' }), card('22222222')],
      NOW
    )
    expect(g.edges.filter((e) => e.type === 'references')).toHaveLength(1)
  })

  it('stats counts match the node set', () => {
    const g = buildBrainGraph(
      [agent('noa'), agent('dave')],
      [mem(1, 'noa', 'hot'), mem(2, 'dave', 'shared')],
      [card('c1', { assignee: 'noa' })],
      NOW
    )
    expect(g.stats.agent_count).toBe(2)
    expect(g.stats.memory_count).toBe(2)
    expect(g.stats.card_count).toBe(1)
    expect(g.stats.edge_count).toBe(g.edges.length)
    expect(g.generated_at).toBe(NOW)
  })
})

describe('getBrainGraph against an in-memory DB (read-only)', () => {
  function seedDb(): Database.Database {
    const db = new Database(':memory:')
    db.exec(`
      CREATE TABLE agents (agent_id TEXT PRIMARY KEY, display TEXT, created_at INTEGER, retired_at INTEGER);
      CREATE TABLE memories (id INTEGER PRIMARY KEY, agent_id TEXT, category TEXT, content TEXT, keywords TEXT, accessed_at INTEGER);
      CREATE TABLE kanban_cards (id TEXT PRIMARY KEY, title TEXT, description TEXT, status TEXT, priority TEXT, assignee TEXT, archived_at INTEGER, updated_at INTEGER);
    `)
    const now = Math.floor(Date.now() / 1000)
    db.prepare('INSERT INTO agents VALUES (?,?,?,?)').run('noa', 'NoA', now, null)
    db.prepare('INSERT INTO agents VALUES (?,?,?,?)').run('old', 'Retired', now, now) // retired -> excluded
    db.prepare('INSERT INTO memories VALUES (?,?,?,?,?,?)').run(1, 'noa', 'hot', 'fresh mem', null, now - 10)
    db.prepare('INSERT INTO memories VALUES (?,?,?,?,?,?)').run(2, 'noa', 'cold', 'stale mem', null, now - MEMORY_WINDOW_SECONDS - 5) // outside window
    db.prepare('INSERT INTO kanban_cards VALUES (?,?,?,?,?,?,?,?)').run('c1', 'card one', null, 'in_progress', 'normal', 'noa', null, now)
    db.prepare('INSERT INTO kanban_cards VALUES (?,?,?,?,?,?,?,?)').run('c2', 'archived', null, 'in_progress', 'high', 'noa', now, now) // archived -> excluded
    db.prepare('INSERT INTO kanban_cards VALUES (?,?,?,?,?,?,?,?)').run('c3', 'low planned', null, 'planned', 'low', 'noa', null, now) // not in_progress & not high/urgent -> excluded
    return db
  }

  it('excludes retired agents, out-of-window memories, archived+non-hot cards', () => {
    const db = seedDb()
    const g = getBrainGraph(db)
    expect(g.nodes.find((n) => n.id === 'agent-old')).toBeUndefined()
    expect(g.nodes.find((n) => n.id === 'agent-noa')).toBeDefined()
    expect(g.nodes.find((n) => n.id === 'mem-1')).toBeDefined()
    expect(g.nodes.find((n) => n.id === 'mem-2')).toBeUndefined()
    expect(g.nodes.find((n) => n.id === 'card-c1')).toBeDefined()
    expect(g.nodes.find((n) => n.id === 'card-c2')).toBeUndefined()
    expect(g.nodes.find((n) => n.id === 'card-c3')).toBeUndefined()
    db.close()
  })
})
