import { getNoaDb } from '../../noa-db.js'
import { json } from '../http-helpers.js'
import type { RouteContext } from './types.js'

// Read-only introspection of the live noa.db (card 38e9a505). The dashboard
// Database view consumes this to render a per-subsystem table map plus, on
// drill, each table's column schema, indexes and foreign keys. Everything here
// is SELECT/PRAGMA only: no write, no arbitrary SQL from the caller. The shared
// server connection is reused (getNoaDb) rather than opening a second handle --
// the route never issues anything but reads, which is the read-only boundary.

export interface DbColumn {
  name: string
  type: string
  pk: boolean
  notnull: boolean
  default: string | null
}

export interface DbForeignKey {
  column: string
  refTable: string
  refColumn: string
}

export interface DbIndex {
  name: string
  unique: boolean
  columns: string[]
}

export interface DbTable {
  name: string
  rowCount: number
  pks: string[]
  columns: DbColumn[]
  indexes: DbIndex[]
  fks: DbForeignKey[]
}

export interface DbSubsystem {
  name: string
  tables: DbTable[]
}

export interface DbSchemaResponse {
  dbPath: string
  tableCount: number
  subsystems: DbSubsystem[]
}

// Map a concrete table name to a human subsystem (alrendszer). Ordered: the
// first prefix that matches wins, so more specific prefixes come first. A table
// matching nothing lands in "Egyéb". This is display grouping only -- it never
// gates access and is safe to extend as the schema grows.
const SUBSYSTEM_RULES: ReadonlyArray<{ name: string; prefixes: string[] }> = [
  { name: 'Memória', prefixes: ['memories', 'memory_', 'daily_log', 'recall'] },
  { name: 'Kanban', prefixes: ['kanban', 'card_', 'cards'] },
  { name: 'Ágens-életciklus és kommunikáció', prefixes: ['agent_', 'agents', 'inter_agent', 'messages', 'conversation_log', 'ack_'] },
  { name: 'Gate és review', prefixes: ['gate_', 'gate', 'review', 'pr_'] },
  { name: 'Token és használat', prefixes: ['token_', 'usage', 'telemetry', 'tool_log', 'cost_'] },
  { name: 'Guard és biztonság', prefixes: ['guard_', 'rules', 'release_freeze', 'autonomy'] },
  { name: 'Ütemezés és feladatok', prefixes: ['schedule', 'scheduled', 'todos', 'todo_', 'background_task'] },
  { name: 'Egészség', prefixes: ['health', 'zepp', 'workout', 'hibiki', 'nutrition'] },
  { name: 'Tanulás és kutatás', prefixes: ['bond', 'srs', 'research', 'ideas', 'journal', 'curator'] },
  { name: 'Rendszer', prefixes: ['sqlite_', 'migrations', 'schema_'] },
]

function subsystemFor(table: string): string {
  const lower = table.toLowerCase()
  for (const rule of SUBSYSTEM_RULES) {
    if (rule.prefixes.some((p) => lower === p || lower.startsWith(p))) return rule.name
  }
  return 'Egyéb'
}

interface RawColumn { cid: number; name: string; type: string; notnull: number; dflt_value: string | null; pk: number }
interface RawFk { table: string; from: string; to: string }
interface RawIndexListRow { name: string; unique: number; origin: string }
interface RawIndexInfoRow { name: string }
interface RawMasterRow { name: string }

function readTable(db: ReturnType<typeof getNoaDb>, name: string): DbTable {
  // better-sqlite3 forbids binding a table name in PRAGMA, so the identifier is
  // interpolated. It is NOT caller-supplied here: `name` comes straight from
  // sqlite_master, so it can only ever be a real existing table. We still quote
  // it defensively against any exotic-but-valid identifier.
  const q = `"${name.replace(/"/g, '""')}"`

  const columns = (db.pragma(`table_info(${q})`) as RawColumn[]).map<DbColumn>((c) => ({
    name: c.name,
    type: c.type || 'ANY',
    pk: c.pk > 0,
    notnull: c.notnull === 1,
    default: c.dflt_value,
  }))
  const pks = columns.filter((c) => c.pk).map((c) => c.name)

  const fks = (db.pragma(`foreign_key_list(${q})`) as RawFk[]).map<DbForeignKey>((f) => ({
    column: f.from,
    refTable: f.table,
    refColumn: f.to,
  }))

  const indexes = (db.pragma(`index_list(${q})`) as RawIndexListRow[]).map<DbIndex>((ix) => ({
    name: ix.name,
    unique: ix.unique === 1,
    columns: (db.pragma(`index_info(${JSON.stringify(ix.name)})`) as RawIndexInfoRow[]).map((r) => r.name),
  }))

  let rowCount = 0
  try {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM ${q}`).get() as { n: number } | undefined
    rowCount = row?.n ?? 0
  } catch {
    rowCount = 0
  }

  return { name, rowCount, pks, columns, indexes, fks }
}

export function buildSchema(db: ReturnType<typeof getNoaDb>): DbSchemaResponse {
  const tables = (
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as RawMasterRow[]
  ).map((r) => r.name)

  const bySubsystem = new Map<string, DbTable[]>()
  for (const t of tables) {
    const sub = subsystemFor(t)
    const list = bySubsystem.get(sub) ?? []
    list.push(readTable(db, t))
    bySubsystem.set(sub, list)
  }

  const subsystems: DbSubsystem[] = [...bySubsystem.entries()]
    .map(([name, tbls]) => ({ name, tables: tbls }))
    .sort((a, b) => a.name.localeCompare(b.name, 'hu'))

  return {
    dbPath: 'store/noa.db',
    tableCount: tables.length,
    subsystems,
  }
}

export async function tryHandleDatabaseSchema(ctx: RouteContext): Promise<boolean> {
  const { res, path, method } = ctx
  if (path !== '/api/database/schema' || method !== 'GET') return false
  json(res, buildSchema(getNoaDb()))
  return true
}
