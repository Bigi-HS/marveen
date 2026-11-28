// De-brand STAGE-2b (card 7684e3ac follow-up): the heartbeat-agent scaffold
// embeds a PROMPT TEMPLATE instructing the headless heartbeat worker to POST
// its report to a hardcoded `"to":"marveen"` recipient. The STAGE-2 code-literal
// sweep (#1146) missed it because the recipient lives inside a template STRING,
// not a code literal a grep-of-identifiers would catch. After the marveen->noa
// identity flip the orchestrator id is MAIN_AGENT_ID, so a hardcoded "marveen"
// recipient would silently stop routing heartbeats to the live orchestrator.
//
// Two assertion styles (mirrors debrand-main-agent-id.test.ts):
//   1. VALUE test   -- render the scaffold and assert the emitted POST targets
//      the MAIN_AGENT_ID constant (env-driven), not a baked literal.
//   2. SOURCE-AUDIT -- pin that the template interpolates ${MAIN_AGENT_ID} and
//      no raw "to":"marveen" recipient literal remains.
//
// Also folds the last benign raw 'marveen' DATA literal (db.ts idea_box schema
// DEFAULT -- dead code, the sole insert path sets `source` explicitly) so the
// cutover ships with no raw marveen routing/data literal (card 18c74501).
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { MAIN_AGENT_ID } from '../config.js'
import { renderClaudeMd } from '../web/heartbeat-agent-scaffold.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
function src(...parts: string[]): string {
  return readFileSync(join(__dirname, '..', ...parts), 'utf8')
}

describe('de-brand STAGE-2b: heartbeat scaffold report recipient', () => {
  it('the rendered POST /api/messages example routes to MAIN_AGENT_ID', () => {
    const md = renderClaudeMd()
    // The emitted instruction must tell the heartbeat worker to POST to the
    // live orchestrator id, whatever MAIN_AGENT_ID resolves to at render time.
    expect(md).toContain(`"to":"${MAIN_AGENT_ID}"`)
  })

  const SRC = src('web', 'heartbeat-agent-scaffold.ts')
  it('imports MAIN_AGENT_ID from config', () => {
    expect(SRC).toMatch(/import\s*\{[^}]*MAIN_AGENT_ID[^}]*\}\s*from\s*'\.\.\/config\.js'/)
  })
  it('the recipient is interpolated from MAIN_AGENT_ID, not a raw marveen literal', () => {
    expect(SRC).toMatch(/"to":"\$\{MAIN_AGENT_ID\}"/)
    expect(SRC).not.toMatch(/"to":"marveen"/)
  })
})

describe('de-brand STAGE-2b: db.ts idea_box source DEFAULT (dead-literal cosmetic)', () => {
  const SRC = src('db.ts')
  it('the idea_box schema DEFAULT is no longer a raw marveen literal', () => {
    // Dead code: createIdea (sole insert path) always supplies `source`
    // explicitly (routes/ideas.ts: data.source ?? 'manual'), so this DEFAULT is
    // never reached. Flipped for de-brand completeness; no migration, fresh DBs
    // only, live table unchanged without a rebuild.
    expect(SRC).not.toMatch(/source TEXT NOT NULL DEFAULT 'marveen'/)
    expect(SRC).toMatch(/source TEXT NOT NULL DEFAULT 'manual'/)
  })
})
