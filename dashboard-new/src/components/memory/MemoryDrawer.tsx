import { useEffect } from 'react'
import { X, Lock } from 'lucide-react'
import { cn } from '@/lib/cn'
import { agentDisplayName } from '@/lib/display-name'
import { MEMORY_TIER_LABEL, MEMORY_TIER_STYLE, splitKeywords } from '@/lib/memory'
import type { MemoryItem, MemoryTier } from '@/types/memory'

const KNOWN_TIERS = new Set<MemoryTier>(['hot', 'warm', 'cold', 'shared'])
function tierOf(category: string): MemoryTier {
  return KNOWN_TIERS.has(category as MemoryTier) ? (category as MemoryTier) : 'cold'
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-2 px-3 py-2">
      <span className="w-28 shrink-0 text-xs text-text-muted">{label}</span>
      <span className="min-w-0 break-words text-xs text-text">{children}</span>
    </div>
  )
}

/**
 * Read-only memory detail drawer (view plan §3 drill): full content plus the row
 * metadata (tier, agent, source, scope, topic, timestamps, embedding state).
 * Contains NO edit/action controls (spec §3.4 single-writer invariant).
 */
export function MemoryDrawer({ item, onClose }: { item: MemoryItem | null; onClose: () => void }) {
  useEffect(() => {
    if (!item) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [item, onClose])

  if (!item) return null

  const tier = tierOf(item.category)
  const style = MEMORY_TIER_STYLE[tier]
  const keywords = splitKeywords(item.keywords)
  const agentName = agentDisplayName(item.agent_id) ?? item.agent_id

  return (
    <div className="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal="true" aria-label="Emlék részletei">
      <div className="absolute inset-0 bg-bg-deep/70" onClick={onClose} aria-hidden="true" />
      <aside className="relative flex h-full w-full max-w-lg flex-col overflow-y-auto border-l border-border bg-bg-surface shadow-xl">
        <div className="sticky top-0 z-10 border-b border-border bg-bg-surface px-5 py-4">
          <button
            type="button"
            onClick={onClose}
            aria-label="Bezárás"
            className="absolute right-4 top-4 text-text-muted hover:text-text focus:outline-none focus:ring-1 focus:ring-accent"
          >
            <X className="h-5 w-5" />
          </button>
          <div className="flex flex-wrap items-center gap-2 pr-8">
            <span className={cn('rounded-full px-2 py-0.5 text-[10px] font-semibold', style.chip)}>
              {MEMORY_TIER_LABEL[tier]}
            </span>
            <span className="font-mono text-[11px] text-text-muted">#{item.id}</span>
            <span className="text-xs font-semibold text-text">{agentName}</span>
            {item.access_scope != null && (
              <span className="flex items-center gap-1 text-[10px] text-text-muted" title={`Csak a tulajdonosé (${item.access_scope})`}>
                <Lock className="h-3 w-3" /> owner-only
              </span>
            )}
          </div>
        </div>

        <div className="flex-1 px-5 py-4">
          <section className="mb-5">
            <h3 className="mb-2 text-[10px] font-semibold uppercase tracking-widest text-text-muted">Tartalom</h3>
            <p className="whitespace-pre-wrap break-words rounded-lg border border-border bg-bg-elevated p-3 text-sm leading-relaxed text-text">
              {item.content}
            </p>
          </section>

          {keywords.length > 0 && (
            <section className="mb-5">
              <h3 className="mb-2 text-[10px] font-semibold uppercase tracking-widest text-text-muted">Kulcsszavak</h3>
              <div className="flex flex-wrap gap-1">
                {keywords.map((k) => (
                  <span key={k} className="rounded bg-bg-elevated/70 px-2 py-0.5 font-mono text-[11px] text-text-muted">
                    {k}
                  </span>
                ))}
              </div>
            </section>
          )}

          <section className="mb-5">
            <h3 className="mb-2 text-[10px] font-semibold uppercase tracking-widest text-text-muted">Metaadatok</h3>
            <div className="divide-y divide-border/40 rounded-lg border border-border bg-bg-elevated">
              <Row label="Tier">{MEMORY_TIER_LABEL[tier]}</Row>
              <Row label="Ágens">{agentName} <span className="font-mono text-text-muted">({item.agent_id})</span></Row>
              {item.source && <Row label="Forrás">{item.source}</Row>}
              {item.topic_key && <Row label="Topic kulcs"><span className="font-mono">{item.topic_key}</span></Row>}
              <Row label="Hozzáférés">{item.access_scope == null ? 'nyilvános (tier)' : `owner-only: ${item.access_scope}`}</Row>
              <Row label="Beágyazás">{item.embedding === undefined ? 'nincs a kliensnek küldve' : 'van'}</Row>
              <Row label="Létrehozva">{item.created_label}</Row>
              <Row label="Elérve">{item.accessed_label}</Row>
            </div>
          </section>
        </div>
      </aside>
    </div>
  )
}
