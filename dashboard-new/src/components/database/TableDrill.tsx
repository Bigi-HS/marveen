import { useState } from 'react'
import { KeyRound, Lock, Database as DatabaseIcon, ChevronLeft } from 'lucide-react'
import { apiGet, ApiError } from '@/lib/api'
import { isAuthError } from '@/lib/auth-error'
import { cn } from '@/lib/cn'
import { formatCell } from '@/lib/database'
import { Skeleton } from '@/components/Skeleton'
import { EmptyState } from '@/components/EmptyState'
import type { DbTable, DbQueryResponse } from '@/types/database'

const SAMPLE_LIMIT = 10

/**
 * Selected-table detail view (card 38e9a505). Schema / indexes / foreign keys
 * from the schema payload, plus an on-demand "last N rows" sample drill that
 * hits GET /api/database/query (read-only, server-side PII masked). Never writes.
 */
export function TableDrill({ table, onBack }: { table: DbTable; onBack: () => void }) {
  const [sample, setSample] = useState<DbQueryResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<Error | null>(null)

  async function loadSample() {
    setLoading(true)
    setError(null)
    try {
      const data = await apiGet<DbQueryResponse>(
        `/api/database/query?table=${encodeURIComponent(table.name)}&limit=${SAMPLE_LIMIT}`,
      )
      setSample(data)
    } catch (err) {
      setError(err as Error)
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="space-y-5">
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={onBack}
          className="flex items-center gap-1 rounded-lg border border-border px-2.5 py-1.5 text-xs text-text-muted transition-colors hover:text-text"
        >
          <ChevronLeft className="h-4 w-4" />
          Vissza
        </button>
        <h2 className="flex items-center gap-2 font-mono text-base text-text">
          <DatabaseIcon className="h-4 w-4 text-accent" />
          {table.name}
        </h2>
        <span className="rounded-full bg-bg-elevated px-2 py-0.5 font-mono text-xs text-text-muted">
          {table.rowCount.toLocaleString('hu-HU')} sor
        </span>
      </div>

      {/* Schema / columns */}
      <section className="surface-card rounded-xl border border-border p-4">
        <h3 className="mb-3 text-xs font-semibold uppercase tracking-[0.1em] text-text-muted">
          Oszlopok ({table.columns.length})
        </h3>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-border text-[10px] uppercase tracking-wide text-text-muted">
                <th className="py-1.5 pr-4 font-medium">Név</th>
                <th className="py-1.5 pr-4 font-medium">Típus</th>
                <th className="py-1.5 pr-4 font-medium">PK</th>
                <th className="py-1.5 pr-4 font-medium">Not null</th>
                <th className="py-1.5 font-medium">Default</th>
              </tr>
            </thead>
            <tbody className="font-mono text-xs">
              {table.columns.map((c) => (
                <tr key={c.name} className="border-b border-border/40 last:border-0">
                  <td className="py-1.5 pr-4 text-text">
                    <span className="flex items-center gap-1">
                      {c.pk && <KeyRound className="h-3 w-3 text-primary" />}
                      {c.name}
                    </span>
                  </td>
                  <td className="py-1.5 pr-4 text-accent">{c.type}</td>
                  <td className="py-1.5 pr-4 text-text-muted">{c.pk ? '✓' : ''}</td>
                  <td className="py-1.5 pr-4 text-text-muted">{c.notnull ? '✓' : ''}</td>
                  <td className="py-1.5 text-text-muted">{c.default ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Foreign keys */}
      {table.fks.length > 0 && (
        <section className="surface-card rounded-xl border border-border p-4">
          <h3 className="mb-3 text-xs font-semibold uppercase tracking-[0.1em] text-text-muted">
            Idegen kulcsok ({table.fks.length})
          </h3>
          <ul className="space-y-1 font-mono text-xs text-text">
            {table.fks.map((fk, i) => (
              <li key={`${fk.column}-${i}`}>
                <span className="text-text-muted">{fk.column}</span>
                <span className="mx-1.5 text-accent">→</span>
                {fk.refTable}.{fk.refColumn}
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* Indexes */}
      {table.indexes.length > 0 && (
        <section className="surface-card rounded-xl border border-border p-4">
          <h3 className="mb-3 text-xs font-semibold uppercase tracking-[0.1em] text-text-muted">
            Indexek ({table.indexes.length})
          </h3>
          <ul className="space-y-1 font-mono text-xs text-text">
            {table.indexes.map((ix) => (
              <li key={ix.name} className="flex flex-wrap items-center gap-2">
                <span>{ix.name}</span>
                {ix.unique && (
                  <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] uppercase text-primary">
                    unique
                  </span>
                )}
                <span className="text-text-muted">({ix.columns.join(', ')})</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* Sample rows (read-only drill, server-side PII masked) */}
      <section className="surface-card rounded-xl border border-border p-4">
        <div className="mb-3 flex items-center justify-between gap-3">
          <h3 className="text-xs font-semibold uppercase tracking-[0.1em] text-text-muted">
            Minta sorok (utolsó {SAMPLE_LIMIT})
          </h3>
          <button
            type="button"
            onClick={loadSample}
            disabled={loading || table.rowCount === 0}
            className={cn(
              'rounded-lg border border-primary/60 px-3 py-1.5 text-xs font-medium text-primary transition-colors',
              'hover:bg-primary/10 disabled:cursor-not-allowed disabled:opacity-40',
            )}
          >
            {sample ? 'Frissítés' : 'Betöltés'}
          </button>
        </div>

        {table.rowCount === 0 && !sample && (
          <EmptyState compact message="A tábla üres." />
        )}

        {loading && (
          <div className="space-y-2">
            {Array.from({ length: 3 }).map((_, i) => (
              <Skeleton key={i} className="h-7 w-full" />
            ))}
          </div>
        )}

        {isAuthError(error) && (
          <EmptyState compact message="Hitelesítés szükséges a minta sorok lekéréséhez." />
        )}
        {error && !isAuthError(error) && (
          <EmptyState
            compact
            message={
              error instanceof ApiError
                ? `A minta nem elérhető (HTTP ${error.status}).`
                : 'A minta most nem elérhető.'
            }
          />
        )}

        {sample && !loading && !error && (
          <SampleTable sample={sample} />
        )}
      </section>
    </div>
  )
}

function SampleTable({ sample }: { sample: DbQueryResponse }) {
  if (sample.rows.length === 0) {
    return <EmptyState compact message="Nincs megjeleníthető sor." />
  }
  const masked = new Set(sample.maskedColumns)
  return (
    <div className="overflow-x-auto">
      {sample.maskedColumns.length > 0 && (
        <p className="mb-2 flex items-center gap-1 text-[10px] text-text-muted">
          <Lock className="h-3 w-3 text-primary" />
          Maszkolt oszlop(ok): {sample.maskedColumns.join(', ')}
        </p>
      )}
      <table className="w-full text-left text-xs">
        <thead>
          <tr className="border-b border-border text-[10px] uppercase tracking-wide text-text-muted">
            {sample.columns.map((c) => (
              <th key={c} className="whitespace-nowrap py-1.5 pr-4 font-medium">
                <span className="flex items-center gap-1">
                  {masked.has(c) && <Lock className="h-2.5 w-2.5 text-primary" />}
                  {c}
                </span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="font-mono">
          {sample.rows.map((row, ri) => (
            <tr key={ri} className="border-b border-border/40 last:border-0">
              {sample.columns.map((c) => (
                <td
                  key={c}
                  className={cn(
                    'max-w-[22rem] truncate py-1.5 pr-4',
                    masked.has(c) ? 'text-primary/80' : 'text-text',
                  )}
                  title={formatCell(row[c])}
                >
                  {formatCell(row[c])}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
