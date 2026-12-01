// Pure helpers for the read-only Database view (card 38e9a505). No DOM, no React
// -- the testable core behind cell rendering and subsystem counts.

import type { DbSchemaResponse, DbSubsystem, DbTable } from '@/types/database'

/** Total row count across every table in a subsystem. */
export function subsystemRowCount(sub: DbSubsystem): number {
  return sub.tables.reduce((sum, t) => sum + t.rowCount, 0)
}

/** Total table count across all subsystems (should equal schema.tableCount). */
export function totalTables(schema: DbSchemaResponse): number {
  return schema.subsystems.reduce((sum, s) => sum + s.tables.length, 0)
}

/** Grand total of rows across the whole database (for the header stat). */
export function totalRows(schema: DbSchemaResponse): number {
  return schema.subsystems.reduce((sum, s) => sum + subsystemRowCount(s), 0)
}

/** Find a table by name across every subsystem (drill lookup). */
export function findTable(schema: DbSchemaResponse, name: string): DbTable | undefined {
  for (const s of schema.subsystems) {
    const t = s.tables.find((x) => x.name === name)
    if (t) return t
  }
  return undefined
}

/**
 * Render a raw SQLite cell value for display in the sample-row drill. Null/blob
 * values get a stable placeholder; strings pass through (already masked on the
 * server for PII columns, so this never un-masks anything). Objects/arrays are
 * JSON-stringified defensively.
 */
export function formatCell(value: unknown): string {
  if (value === null || value === undefined) return '∅'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value)
  }
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/** True when a column is masked in the given query response. */
export function isMaskedColumn(maskedColumns: string[], column: string): boolean {
  return maskedColumns.includes(column)
}
