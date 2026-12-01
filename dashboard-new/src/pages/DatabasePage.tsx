import { useState } from 'react'
import { Database as DatabaseIcon } from 'lucide-react'
import { usePolling } from '@/hooks/usePolling'
import { isAuthError } from '@/lib/auth-error'
import { totalRows, findTable } from '@/lib/database'
import { AuthRequired } from '@/components/AuthRequired'
import { Skeleton } from '@/components/Skeleton'
import { EmptyState } from '@/components/EmptyState'
import { SchemaList } from '@/components/database/SchemaList'
import { TableDrill } from '@/components/database/TableDrill'
import type { DbSchemaResponse } from '@/types/database'

/**
 * Database (noa.db) read-only view (card 38e9a505). Browse the live schema by
 * subsystem, drill a table for its columns / indexes / foreign keys, and pull a
 * server-side PII-masked sample of its last rows. Read-only by design: no query
 * box, no mutation path (spec §3.4 / §4.3). Memory/Database changes do not ride
 * the SSE stream (gotcha 7), so this uses a plain 30s polling backstop.
 */
export function DatabasePage() {
  const schema = usePolling<DbSchemaResponse>('/api/database/schema')
  const [drillTable, setDrillTable] = useState<string | null>(null)

  if (isAuthError(schema.error)) return <AuthRequired />

  if (schema.loading && !schema.data) {
    return (
      <div className="space-y-2">
        {Array.from({ length: 6 }).map((_, i) => (
          <Skeleton key={i} className="h-12 w-full" />
        ))}
      </div>
    )
  }

  if (schema.error && !schema.data) {
    return <EmptyState message="Az adatbázis-séma most nem elérhető." />
  }

  const data = schema.data
  if (!data || data.subsystems.length === 0) {
    return <EmptyState message="Nincs megjeleníthető tábla." />
  }

  const selected = drillTable ? findTable(data, drillTable) : undefined

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-center gap-3">
        <h1 className="flex items-center gap-2 text-lg font-semibold text-text">
          <DatabaseIcon className="h-5 w-5 text-accent" />
          Adatbázis
          <span className="font-mono text-xs font-normal text-text-muted">{data.dbPath}</span>
        </h1>
        <span className="rounded-full bg-bg-elevated px-2.5 py-0.5 font-mono text-xs text-text-muted">
          {data.tableCount} tábla · {totalRows(data).toLocaleString('hu-HU')} sor · csak olvasható
        </span>
      </header>

      {selected ? (
        <TableDrill table={selected} onBack={() => setDrillTable(null)} />
      ) : (
        <SchemaList schema={data} onDrill={(t) => setDrillTable(t.name)} />
      )}
    </div>
  )
}
