import { describe, it, expect } from 'vitest'
import {
  subsystemRowCount,
  totalTables,
  totalRows,
  findTable,
  formatCell,
  isMaskedColumn,
} from './database'
import type { DbSchemaResponse, DbTable } from '@/types/database'

function mkTable(name: string, rowCount: number, fks = 0): DbTable {
  return {
    name,
    rowCount,
    pks: ['id'],
    columns: [{ name: 'id', type: 'INTEGER', pk: true, notnull: true, default: null }],
    indexes: [],
    fks: Array.from({ length: fks }).map((_, i) => ({
      column: `c${i}`,
      refTable: 'other',
      refColumn: 'id',
    })),
  }
}

const SCHEMA: DbSchemaResponse = {
  dbPath: 'store/noa.db',
  tableCount: 3,
  subsystems: [
    { name: 'Memória', tables: [mkTable('memories', 100), mkTable('daily_log', 20)] },
    { name: 'Kanban', tables: [mkTable('kanban_cards', 50, 1)] },
  ],
}

describe('database view pure helpers (card 38e9a505)', () => {
  it('subsystemRowCount sums rows across a subsystem', () => {
    expect(subsystemRowCount(SCHEMA.subsystems[0])).toBe(120)
    expect(subsystemRowCount(SCHEMA.subsystems[1])).toBe(50)
  })

  it('totalTables counts across all subsystems', () => {
    expect(totalTables(SCHEMA)).toBe(3)
  })

  it('totalRows sums every table in the database', () => {
    expect(totalRows(SCHEMA)).toBe(170)
  })

  it('findTable locates a table across subsystems', () => {
    expect(findTable(SCHEMA, 'kanban_cards')?.rowCount).toBe(50)
    expect(findTable(SCHEMA, 'memories')?.name).toBe('memories')
    expect(findTable(SCHEMA, 'nonexistent')).toBeUndefined()
  })

  it('formatCell renders null/undefined as the empty glyph', () => {
    expect(formatCell(null)).toBe('∅')
    expect(formatCell(undefined)).toBe('∅')
  })

  it('formatCell passes strings through and stringifies scalars', () => {
    expect(formatCell('hello')).toBe('hello')
    expect(formatCell(42)).toBe('42')
    expect(formatCell(true)).toBe('true')
  })

  it('formatCell JSON-stringifies objects', () => {
    expect(formatCell({ a: 1 })).toBe('{"a":1}')
  })

  it('isMaskedColumn reflects the masked set', () => {
    expect(isMaskedColumn(['content', 'text'], 'content')).toBe(true)
    expect(isMaskedColumn(['content'], 'id')).toBe(false)
  })
})
