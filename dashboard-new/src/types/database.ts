// Shape of the read-only Database view payloads (card 38e9a505). Mirrors the
// backend route types in src/web/routes/database-schema.ts and database-query.ts.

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

export interface DbQueryResponse {
  table: string
  limit: number
  rowCount: number
  columns: string[]
  rows: Array<Record<string, unknown>>
  maskedColumns: string[]
}
