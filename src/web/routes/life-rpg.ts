/**
 * POST /api/life/event  — ingest a life_event (W1-W4 enforcement).
 * GET  /api/life/state/:domain — read derived state.
 */

import { getDb } from '../../db.js'
import { json, readBody } from '../http-helpers.js'
import type { RouteContext } from './types.js'
import { ingestLifeEvent, recomputeLifeState, getLifeState } from '../life-rpg.js'

const VALID_DOMAINS = new Set(['fitness', 'learning', 'habit', 'nutrition', 'mind'])
const VALID_SOURCES = new Set(['zepp', 'bond', 'obsidian', 'manual', 'hibiki'])

export async function tryHandleLifeRpg(ctx: RouteContext): Promise<boolean> {
  const { req, res, url } = ctx
  const db = getDb()

  // POST /api/life/event
  if (req.method === 'POST' && url.pathname === '/api/life/event') {
    const body = await readBody(req)
    let raw: Record<string, unknown>
    try {
      raw = JSON.parse(body.toString())
    } catch {
      json(res, { error: 'invalid JSON' }, 400)
      return true
    }

    const { ts, source, domain, kind, value, unit, confidence, meta } = raw as Record<string, unknown>

    if (typeof ts !== 'number' || !Number.isFinite(ts)) {
      json(res, { error: 'ts (epoch ms) required' }, 400)
      return true
    }
    if (typeof source !== 'string' || !VALID_SOURCES.has(source)) {
      json(res, { error: `source must be one of ${[...VALID_SOURCES].join(', ')}` }, 400)
      return true
    }
    if (typeof domain !== 'string' || !VALID_DOMAINS.has(domain)) {
      json(res, { error: `domain must be one of ${[...VALID_DOMAINS].join(', ')}` }, 400)
      return true
    }
    if (typeof kind !== 'string' || !kind.trim()) {
      json(res, { error: 'kind required' }, 400)
      return true
    }

    // W1: strip any client-supplied xp/level/state fields before ingest.
    // These fields are silently dropped -- the rule engine is the sole authority.
    const { xp: _xp, level: _level, life_state: _st, ..._ } = raw as Record<string, unknown>

    const result = ingestLifeEvent(db, {
      ts: ts as number,
      source: source as string,
      domain: domain as string,
      kind: kind as string,
      value: typeof value === 'number' ? value : null,
      unit: typeof unit === 'string' ? unit : null,
      confidence: typeof confidence === 'string' ? confidence : 'measured',
      meta: meta && typeof meta === 'object' ? meta as Record<string, unknown> : undefined,
    })

    // W4: derive is decoupled -- fire async, failure does not bubble to caller.
    setImmediate(() => {
      try { recomputeLifeState(db, domain as string) } catch { /* ignore */ }
    })

    json(res, { ok: true, id: result.id, xp: result.xp, rule_version: result.rule_version }, 201)
    return true
  }

  // GET /api/life/state/:domain
  const stateMatch = url.pathname.match(/^\/api\/life\/state\/([^/]+)$/)
  if (req.method === 'GET' && stateMatch) {
    const domain = stateMatch[1]
    if (!VALID_DOMAINS.has(domain)) {
      json(res, { error: `unknown domain` }, 400)
      return true
    }
    const state = getLifeState(db, domain)
    if (!state) {
      // No events yet -- return zero state rather than 404 (empty-but-valid).
      json(res, { domain, level: 1, xp_total: 0, streak_days: 0, last_event_ts: null })
      return true
    }
    json(res, state)
    return true
  }

  return false
}
