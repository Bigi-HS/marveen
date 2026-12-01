import { useState } from 'react'
import { ChevronDown, ChevronRight, Table2 } from 'lucide-react'
import { cn } from '@/lib/cn'
import { subsystemRowCount } from '@/lib/database'
import type { DbSchemaResponse, DbTable } from '@/types/database'

/**
 * Subsystem accordion for the Database view (card 38e9a505). Each panel is one
 * alrendszer; expanding it lists its tables with a row-count badge and a drill
 * button. Clicking a table raises onDrill so the page swaps to TableDrill.
 * Read-only / browse-only (no query box, spec §4.3).
 */
export function SchemaList({
  schema,
  onDrill,
}: {
  schema: DbSchemaResponse
  onDrill: (table: DbTable) => void
}) {
  // First subsystem open by default so the view is never a wall of collapsed rows.
  const [open, setOpen] = useState<Set<string>>(
    () => new Set(schema.subsystems.slice(0, 1).map((s) => s.name)),
  )

  function toggle(name: string) {
    setOpen((prev) => {
      const next = new Set(prev)
      if (next.has(name)) next.delete(name)
      else next.add(name)
      return next
    })
  }

  return (
    <div className="space-y-2">
      {schema.subsystems.map((sub) => {
        const isOpen = open.has(sub.name)
        return (
          <div key={sub.name} className="surface-card overflow-hidden rounded-xl border border-border">
            <button
              type="button"
              onClick={() => toggle(sub.name)}
              className="flex w-full items-center gap-2 px-4 py-3 text-left transition-colors hover:bg-bg-elevated/50"
            >
              {isOpen ? (
                <ChevronDown className="h-4 w-4 shrink-0 text-text-muted" />
              ) : (
                <ChevronRight className="h-4 w-4 shrink-0 text-text-muted" />
              )}
              <span className="flex-1 text-sm font-medium text-text">{sub.name}</span>
              <span className="font-mono text-[10px] text-text-muted">
                {sub.tables.length} tábla · {subsystemRowCount(sub).toLocaleString('hu-HU')} sor
              </span>
            </button>

            {isOpen && (
              <ul className="border-t border-border/60">
                {sub.tables.map((t) => (
                  <li key={t.name}>
                    <button
                      type="button"
                      onClick={() => onDrill(t)}
                      className={cn(
                        'flex w-full items-center gap-2 px-4 py-2 text-left transition-colors',
                        'border-b border-border/30 last:border-0 hover:bg-bg-elevated/40',
                      )}
                    >
                      <Table2 className="h-3.5 w-3.5 shrink-0 text-accent" />
                      <span className="flex-1 truncate font-mono text-xs text-text">{t.name}</span>
                      <span className="font-mono text-[10px] text-text-muted">
                        {t.rowCount.toLocaleString('hu-HU')} sor
                      </span>
                      {t.fks.length > 0 && (
                        <span className="rounded bg-accent/10 px-1.5 py-0.5 text-[9px] uppercase text-accent">
                          {t.fks.length} fk
                        </span>
                      )}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )
      })}
    </div>
  )
}
