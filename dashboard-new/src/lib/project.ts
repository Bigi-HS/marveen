/**
 * Canonical card-code taxonomy prefixes (card cf0d1bfe, enum-widen Boss TG4599;
 * TAXO-UPDATE card 81c044dc). Mirrors the server-side `CARD_PROJECTS` in
 * src/noa-kanban.ts -- the two lists must stay in lock-step; the server is the
 * source of truth and rejects any value outside this set on the write path
 * (#439). 27 prefixes: PA retired (folded to ASST) and DUB/DL retired (folded to
 * CONT) on the server; APP (phone + desktop apps) and SPEC (spec writing) added
 * as their own lanes. Order matches the server declaration; this is the validity
 * set, NOT the display-lane order.
 */
export const CARD_PROJECTS = [
  'DASH', 'CORE', 'MEM', 'OPS', 'ENG', 'AGENT', 'KANB', 'FIX', 'WEB', 'OAUTH', 'SEC',
  'APP', 'SPEC',
  'CONT', 'DISC', 'BIGI', 'FABLE', 'KHOOT', 'VOICE', 'CV',
  'ASST', 'EDU', 'WELL', 'DEC', 'RES', 'DND', 'BUCC',
] as const

/**
 * CONT-family: content sub-topics that are first-class project VALUES on the
 * server, but on the board they render under the single CONT lane (Boss TG4599:
 * "több kód, 1 vizuális lane"). groupCardsByProject folds these into CONT.
 * TAXO-TRIM (card 81c044dc): DUB + DL retired, leaving DISC/BIGI.
 */
export const CONT_FAMILY = ['DISC', 'BIGI'] as const

/**
 * DISPLAY-lane order for the project-grouped board view: CARD_PROJECTS minus the
 * CONT-family members (they collapse into the CONT lane, so they are not their
 * own lanes). CONT itself stays and represents the whole family.
 */
export const PROJECT_LANES = CARD_PROJECTS.filter(
  (p) => !(CONT_FAMILY as readonly string[]).includes(p),
)

/** Header label for the uncategorized (null / non-canonical) project lane. */
export const PROJECT_GROUP_OTHER_LABEL = 'Egyéb'

/**
 * Prefix for the derived display label when a card has no project (card
 * d24f63f0). Not a canonical taxonomy value -- just the uncategorized bucket name
 * (the same case the "Egyéb" lane renders). Mirrors the server UNSORTED_LABEL_PREFIX.
 */
export const UNSORTED_LABEL_PREFIX = 'UNSORTED'

/**
 * Derive the human-legible `<PROJECT>-<id>` display label for a card (card
 * d24f63f0, Boss TG7471). Example: project=DASH, id=8c823cdc -> `DASH-8c823cdc`.
 *
 * Mirror of the server-side deriveCardLabel (src/noa-kanban.ts). The API already
 * sends a `label` field; this client-side fallback lets the dashboard render the
 * label even against an older API response that omits it. Display-only: computed
 * from project + id, never truncates the id. A null/undefined/blank project
 * yields `UNSORTED-<id>`; the prefix is upper-cased for canonical casing.
 */
export function deriveCardLabel(project: string | null | undefined, id: string): string {
  const prefix =
    project != null && project.trim() !== '' ? project.trim().toUpperCase() : UNSORTED_LABEL_PREFIX
  return `${prefix}-${id}`
}
