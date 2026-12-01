import { getNoaDb } from '../../noa-db.js'
import { json } from '../http-helpers.js'
import type { RouteContext } from './types.js'

// Read-only sample-row drill for the dashboard Database view (card 38e9a505).
// GET /api/database/query?table=<name>&limit=<N>
//
// Security boundary (spec §3.4 / §4.3, MVP):
//  - NO arbitrary SQL. The only caller input is a table name, which must match a
//    real table from sqlite_master exactly; anything else -> 400. There is no
//    WHERE/ORDER/column selection surface, so injection has no entry point.
//  - PII masking: sensitive columns are masked in the handler BEFORE the JSON is
//    serialised, mirroring the embedding-strip pattern in memories.ts (line 258).
//    A masked cell never leaves the process in clear text.
//  - SELECT only; the shared connection issues nothing but reads here.

const MAX_LIMIT = 100
const DEFAULT_LIMIT = 10

// Per-table column masking rules. Keyed by table name; value maps a column name
// to how its value is rendered. Columns absent from the map are returned as-is.
// These mirror the contract's PII rules.
type MaskKind = 'redact' | 'truncate' | 'label'
interface MaskRule { column: string; kind: MaskKind; label: string }

const MASK_RULES: Record<string, MaskRule[]> = {
  memories: [{ column: 'content', kind: 'truncate', label: '[CONTENT]' }],
  conversation_log: [{ column: 'text', kind: 'truncate', label: '[TEXT]' }],
  token_usage: [{ column: 'content_preview', kind: 'label', label: '[PREVIEW]' }],
  agent_tokens: [{ column: 'token_sha256', kind: 'redact', label: '[REDACTED]' }],
}

// A conservative column-name allowlist of things that should always be hidden
// regardless of table (defence in depth -- a renamed/forked table still masks).
const ALWAYS_REDACT = new Set(['token', 'token_sha256', 'secret', 'password', 'api_key', 'bearer'])

function maskValue(rule: MaskRule, raw: unknown): string {
  if (rule.kind === 'redact') return rule.label
  if (rule.kind === 'label') return rule.label
  // truncate: show a short, non-sensitive prefix so the row is still identifiable
  // but the bulk of the (potentially private) content never leaves the server.
  if (typeof raw === 'string' && raw.length > 0) {
    const head = raw.slice(0, 50)
    return raw.length > 50 ? `${head}… ${rule.label}` : head
  }
  return rule.label
}

export interface DbQueryResponse {
  table: string
  limit: number
  rowCount: number
  columns: string[]
  rows: Array<Record<string, unknown>>
  maskedColumns: string[]
}

function listTables(db: ReturnType<typeof getNoaDb>): Set<string> {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as Array<{ name: string }>
  return new Set(rows.map((r) => r.name))
}

export async function tryHandleDatabaseQuery(ctx: RouteContext): Promise<boolean> {
  const { res, path, method, url } = ctx
  if (path !== '/api/database/query' || method !== 'GET') return false

  const table = (url.searchParams.get('table') || '').trim()
  if (!table) {
    json(res, { error: 'table query parameter is required' }, 400)
    return true
  }

  const db = getNoaDb()
  const tables = listTables(db)
  // Exact match against a real table name is the ONLY accepted input. This both
  // rejects injection and avoids leaking sqlite internal tables.
  if (!tables.has(table)) {
    json(res, { error: `Unknown table: ${JSON.stringify(table)}` }, 400)
    return true
  }

  const rawLimit = parseInt(url.searchParams.get('limit') || String(DEFAULT_LIMIT), 10)
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), MAX_LIMIT) : DEFAULT_LIMIT

  // `table` is validated to be a real table name above; quote defensively.
  const q = `"${table.replace(/"/g, '""')}"`

  // Prefer newest rows when a rowid exists; fall back to a plain limited scan for
  // WITHOUT ROWID tables. Both are read-only.
  let rawRows: Array<Record<string, unknown>>
  try {
    rawRows = db.prepare(`SELECT * FROM ${q} ORDER BY rowid DESC LIMIT ?`).all(limit) as Array<Record<string, unknown>>
  } catch {
    rawRows = db.prepare(`SELECT * FROM ${q} LIMIT ?`).all(limit) as Array<Record<string, unknown>>
  }

  const columns = rawRows.length > 0 ? Object.keys(rawRows[0]) : []
  const perTable = MASK_RULES[table] ?? []
  const ruleByColumn = new Map(perTable.map((r) => [r.column, r] as const))
  const maskedColumns = new Set<string>()

  const rows = rawRows.map((row) => {
    const out: Record<string, unknown> = {}
    for (const [col, val] of Object.entries(row)) {
      // embedding blobs are never useful in the UI and can be large/binary.
      if (col === 'embedding') {
        out[col] = val == null ? null : '[BLOB]'
        if (val != null) maskedColumns.add(col)
        continue
      }
      const rule = ruleByColumn.get(col)
      if (rule) {
        out[col] = maskValue(rule, val)
        maskedColumns.add(col)
        continue
      }
      if (ALWAYS_REDACT.has(col.toLowerCase())) {
        out[col] = val == null ? null : '[REDACTED]'
        if (val != null) maskedColumns.add(col)
        continue
      }
      out[col] = val
    }
    return out
  })

  const body: DbQueryResponse = {
    table,
    limit,
    rowCount: rows.length,
    columns,
    rows,
    maskedColumns: [...maskedColumns].sort(),
  }
  json(res, body)
  return true
}
