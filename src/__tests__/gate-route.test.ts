import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest'
import { Readable } from 'node:stream'
import { rmSync } from 'node:fs'
import { initDatabase } from '../db.js'
import { subscribeDashboardEvents, type DashboardEvent } from '../event-bus.js'
import { tryHandleGate, __setGatePrFetcher, __setGateAuthorFetcher, __resetGateAuthorFetcher } from '../web/routes/gate.js'
import { insertPrAuthor } from '../web/gate-db.js'
import { getDb } from '../db.js'
import { GATE_REVIEWERS, type GithubPrInfo } from '../web/gate-check.js'
import { ADMIN_SCOPE, type AgentIdentity } from '../web/agent-token-registry.js'

const TEST_DB = '/tmp/test-gate-route.db'
const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)

function cleanDb() {
  for (const s of ['', '-wal', '-shm']) rmSync(TEST_DB + s, { force: true })
}

async function call(method: string, fullPath: string, body?: unknown, identity?: AgentIdentity) {
  const url = new URL('http://x' + fullPath)
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]) as never
  const captured: { status: number; body: any } = { status: 200, body: undefined }
  const res = {
    writeHead(status: number) {
      captured.status = status
      return res
    },
    end(b?: string) {
      captured.body = b ? JSON.parse(b) : undefined
    },
  } as never
  const handled = await tryHandleGate({ req, res, method, path: url.pathname, url, identity } as never)
  return { handled, ...captured }
}

// Identities for MG-SEC4 reviewer-binding tests.
const thorId: AgentIdentity = { agentId: 'thor', scopes: ['message:send'], source: 'agent' }
const daveId: AgentIdentity = { agentId: 'dave', scopes: ['message:send'], source: 'agent' }
const chadId: AgentIdentity = { agentId: 'chad', scopes: ['message:send'], source: 'agent' }
const operatorId: AgentIdentity = { agentId: 'marveen', scopes: [ADMIN_SCOPE], source: 'operator' }
const marveenAgentToken: AgentIdentity = { agentId: 'marveen', scopes: [ADMIN_SCOPE], source: 'agent' }

// Default stub: a non-security PR on SHA_A. Individual tests override.
function stubPr(info: Partial<GithubPrInfo> = {}) {
  __setGatePrFetcher(async () => ({ headSha: info.headSha ?? SHA_A, files: info.files ?? ['src/db.ts'] }))
}

beforeEach(() => {
  cleanDb()
  initDatabase(TEST_DB)
  stubPr()
})
afterAll(() => cleanDb())

describe('POST /api/gate/approve (MG-AC1, MG-AC2)', () => {
  it('rejects an invalid reviewer with 400', async () => {
    const r = await call('POST', '/api/gate/approve', { pr_number: 207, head_sha: SHA_A, reviewer: 'alice', verdict: 'approved' })
    expect(r.status).toBe(400)
  })

  it('(card 08ea0772) the invalid-reviewer 400 message lists EVERY allowlisted reviewer, derived from GATE_REVIEWERS', async () => {
    const r = await call('POST', '/api/gate/approve', { pr_number: 207, head_sha: SHA_A, reviewer: 'alice', verdict: 'approved' })
    expect(r.status).toBe(400)
    // drift-proof: the message must name each reviewer, so it can never desync
    // from the allowlist again (the old literal omitted 'design').
    for (const reviewer of GATE_REVIEWERS) {
      expect(r.body.error).toContain(reviewer)
    }
    expect(r.body.error).toContain('design')
  })

  it('rejects a truncated head_sha with 400', async () => {
    const r = await call('POST', '/api/gate/approve', { pr_number: 207, head_sha: 'abc123', reviewer: 'dave', verdict: 'approved' })
    expect(r.status).toBe(400)
  })

  it('rejects an invalid verdict and a non-positive pr_number with 400', async () => {
    expect((await call('POST', '/api/gate/approve', { pr_number: 207, head_sha: SHA_A, reviewer: 'dave', verdict: 'meh' })).status).toBe(400)
    expect((await call('POST', '/api/gate/approve', { pr_number: 0, head_sha: SHA_A, reviewer: 'dave', verdict: 'approved' })).status).toBe(400)
  })

  it('inserts a valid approval and returns 201 with a server-stamped recorded_at', async () => {
    const before = Math.floor(Date.now() / 1000)
    const r = await call('POST', '/api/gate/approve', {
      pr_number: 207,
      head_sha: SHA_A,
      reviewer: 'dave',
      verdict: 'approved',
      recorded_by: 'impersonator', // body claim must be IGNORED (card 413a6b56)
      recorded_at: 1, // caller value must be IGNORED
    })
    expect(r.status).toBe(201)
    expect(r.body.id).toBeGreaterThan(0)
    expect(r.body.recorded_at).toBeGreaterThanOrEqual(before)
    // No authenticated identity in this call -> falls back to 'unknown', not 'impersonator'
    expect(r.body.recorded_by).toBe('unknown')
  })

  it('card-413a6b56: recorded_by is derived from authenticated identity, not body', async () => {
    // With a valid identity, the server uses agentId, ignoring any body-supplied recorded_by.
    const r = await call('POST', '/api/gate/approve', {
      pr_number: 207,
      head_sha: SHA_A,
      reviewer: 'thor',
      verdict: 'approved',
      recorded_by: 'impersonator', // must be IGNORED
    }, thorId)
    expect(r.status).toBe(201)
    expect(r.body.recorded_by).toBe('thor') // from identity.agentId, not the body
  })

  it('card-413a6b56: operator relay uses operator identity as recorded_by', async () => {
    // An operator (marveen) filling a dave seat records as 'marveen', not 'dave'.
    // This is correct: recorded_by = who called the endpoint (the recorder), not the reviewer.
    const r = await call('POST', '/api/gate/approve', {
      pr_number: 207,
      head_sha: SHA_A,
      reviewer: 'dave',
      verdict: 'approved',
      recorded_by: 'dave', // operator body claim -- still overridden by identity
    }, operatorId)
    expect(r.status).toBe(201)
    expect(r.body.recorded_by).toBe('marveen') // operatorId.agentId
  })
})

describe('GET /api/gate/check (MG-AC3, MG-AC4, MG-AC6)', () => {
  async function approve(reviewer: string, verdict = 'approved', sha = SHA_A) {
    await call('POST', '/api/gate/approve', { pr_number: 207, head_sha: sha, reviewer, verdict })
  }

  it('400 when pr param is missing or not a positive int', async () => {
    expect((await call('GET', '/api/gate/check')).status).toBe(400)
    expect((await call('GET', '/api/gate/check?pr=0')).status).toBe(400)
    expect((await call('GET', '/api/gate/check?pr=abc')).status).toBe(400)
  })

  it('passes once both required reviewers approved the live sha', async () => {
    await approve('thor')
    await approve('dave')
    const r = await call('GET', '/api/gate/check?pr=207')
    expect(r.status).toBe(200)
    expect(r.body.pass).toBe(true)
    expect(r.body.required).toEqual(['thor', 'dave'])
    expect(r.body.missing).toEqual([])
  })

  it('a security-path PR requires chad', async () => {
    stubPr({ files: ['scripts/hooks/guardrail-x.py'] })
    await approve('thor')
    await approve('dave')
    const r = await call('GET', '/api/gate/check?pr=207')
    expect(r.body.required).toEqual(['thor', 'dave', 'chad'])
    expect(r.body.missing).toEqual(['chad'])
    expect(r.body.pass).toBe(false)
  })

  it('latest-wins: approve -> block -> approve clears the block (card e48ad18c)', async () => {
    await approve('thor')
    await approve('dave')
    await approve('dave', 'blocked')
    await approve('dave', 'approved') // latest approve clears the block
    const r = await call('GET', '/api/gate/check?pr=207')
    expect(r.body.blocked).not.toContain('dave')
    expect(r.body.approved).toContain('dave')
    expect(r.body.pass).toBe(true) // both required seats cleared by latest-wins
  })

  it('approvals on an old sha do not count after a new commit (MG-AC6)', async () => {
    await approve('thor', 'approved', SHA_A)
    await approve('dave', 'approved', SHA_A)
    stubPr({ headSha: SHA_B }) // PR got a new commit
    const r = await call('GET', '/api/gate/check?pr=207')
    expect(r.body.head_sha).toBe(SHA_B)
    expect(r.body.pass).toBe(false)
    expect(r.body.missing).toEqual(['thor', 'dave'])
  })

  it('returns 502 if the GitHub fetch fails', async () => {
    __setGatePrFetcher(async () => {
      throw new Error('GitHub PR fetch failed (404)')
    })
    const r = await call('GET', '/api/gate/check?pr=207')
    expect(r.status).toBe(502)
  })
})

describe('override lifecycle over HTTP (MG-AC7)', () => {
  it('override clears the gate, consume re-closes it, consume is idempotent, wrong sha 404s', async () => {
    // No approvals -> gate fails.
    expect((await call('GET', '/api/gate/check?pr=207')).body.pass).toBe(false)

    // Override -> pass with override_active.
    const ov = await call('POST', '/api/gate/override', { pr_number: 207, head_sha: SHA_A, reason: 'prod down, Boss approved' })
    expect(ov.status).toBe(201)
    expect(ov.body.active).toBe(true)
    const checked = await call('GET', '/api/gate/check?pr=207')
    expect(checked.body.pass).toBe(true)
    expect(checked.body.override_active).toBe(true)

    // Consume after a (simulated) successful merge.
    const consumed = await call('POST', '/api/gate/consume-override', { pr_number: 207, head_sha: SHA_A })
    expect(consumed.status).toBe(200)
    expect(consumed.body.consumed).toBe(true)

    // Gate re-closes (original approvals still missing).
    expect((await call('GET', '/api/gate/check?pr=207')).body.pass).toBe(false)

    // Idempotent: second consume still 200.
    expect((await call('POST', '/api/gate/consume-override', { pr_number: 207, head_sha: SHA_A })).status).toBe(200)

    // Wrong sha -> 404.
    expect((await call('POST', '/api/gate/consume-override', { pr_number: 207, head_sha: SHA_B })).status).toBe(404)
  })

  it('override requires a non-empty reason', async () => {
    expect((await call('POST', '/api/gate/override', { pr_number: 207, head_sha: SHA_A, reason: '   ' })).status).toBe(400)
  })
})

describe('append-only enforcement (MG-SEC3)', () => {
  it('DELETE and PATCH on any gate resource return 405', async () => {
    expect((await call('DELETE', '/api/gate/approvals/42')).status).toBe(405)
    expect((await call('PATCH', '/api/gate/approve/42')).status).toBe(405)
  })
})

describe('reviewer identity binding (MG-SEC4 BLOCK, card db9bc192)', () => {
  const approve = (reviewer: string, identity?: AgentIdentity) =>
    call('POST', '/api/gate/approve', { pr_number: 207, head_sha: SHA_A, reviewer, verdict: 'approved' }, identity)

  it('per-agent token can approve as itself', async () => {
    expect((await approve('thor', thorId)).status).toBe(201)
    expect((await approve('dave', daveId)).status).toBe(201)
    expect((await approve('chad', chadId)).status).toBe(201)
  })

  it('per-agent token cannot approve as a different reviewer (403)', async () => {
    const r = await approve('thor', daveId)  // dave-token claiming to be thor
    expect(r.status).toBe(403)
    expect(r.body.error).toMatch(/dave.*thor|token identity/)
  })

  it('per-agent token cannot self-approve as all three reviewers', async () => {
    // A compromised dave token must not be able to fill all three seats.
    expect((await approve('thor', daveId)).status).toBe(403)
    expect((await approve('chad', daveId)).status).toBe(403)
  })

  it('non-design per-agent token cannot spoof the design seat (403)', async () => {
    // A dave-token claiming reviewer='design' must be rejected: the C-BIND is
    // generic, so the design seat is bound to the token identity like any other.
    const r = await approve('design', daveId)  // dave-token claiming to be design
    expect(r.status).toBe(403)
    expect(r.body.error).toMatch(/dave.*design|token identity/)
  })

  it('operator/admin token can relay any reviewer (NoA author-deferral relay)', async () => {
    expect((await approve('thor', operatorId)).status).toBe(201)
    expect((await approve('dave', operatorId)).status).toBe(201)
    expect((await approve('chad', operatorId)).status).toBe(201)
  })

  it('per-agent token with ADMIN_SCOPE (marveen own token) can relay (admin scope wins)', async () => {
    // marveen's per-agent token carries ADMIN_SCOPE -> relay allowed even with source='agent'.
    expect((await approve('dave', marveenAgentToken)).status).toBe(201)
  })

  it('no identity (test call without auth middleware) treated as admin/relay', async () => {
    // Existing tests call without identity -> MG-SEC4 check is skipped -> backward compatible.
    expect((await approve('dave')).status).toBe(201)
  })
})

// Design-seat binding over HTTP (card b77c9a31). The `design` required seat is a
// literal seat TOKEN; the live agent that may FILL it is getDesignSeat() (thor by
// default, the agent-config owner). Before this fix the seat was unfillable: no
// per-agent token has agentId==='design', so MG-SEC4 rejected every attempt to
// record reviewer='design' -> every ui_touched PR dead-ended at missing:['design'].
// The fix lets the design-seat OWNER's token record the design approval, under the
// SAME MG-SEC4 binding (a non-owner token still cannot fill it -- no seat-spoof).
describe('POST /api/gate/approve -- design-seat binding (MG-SEC4, card b77c9a31)', () => {
  const PR = 820
  const approve = (reviewer: string, identity?: AgentIdentity) =>
    call('POST', '/api/gate/approve', { pr_number: PR, head_sha: SHA_A, reviewer, verdict: 'approved' }, identity)

  // No fleet-author for PR 820 (so MG-SEC5 never blocks an unrelated seat here);
  // stub the author fetcher to null to avoid a live GitHub call (fail-closed 403).
  beforeEach(() => __setGateAuthorFetcher(async () => null))
  afterEach(() => __resetGateAuthorFetcher())

  // Fixture 2 (owner fills the seat): the design owner (thor), token-bound, records
  // reviewer='design' -> 201. A ui_touched PR then PASSES once thor fills the thor,
  // dave and design seats (operator relay fills dave for the fixture).
  it('design owner (thor) token may record reviewer=design -> 201', async () => {
    const r = await approve('design', thorId)
    expect(r.status).toBe(201)
  })

  it('a ui_touched PR PASSES once the design owner fills the design seat', async () => {
    stubPr({ files: ['src/web/public/app.css'] }) // UI-surface -> design seat required
    expect((await approve('thor', thorId)).status).toBe(201)
    expect((await approve('dave', daveId)).status).toBe(201)
    expect((await approve('design', thorId)).status).toBe(201) // owner fills design seat
    const chk = await call('GET', '/api/gate/check?pr=' + PR)
    expect(chk.body.required).toContain('design')
    expect(chk.body.ui_touched).toBe(true)
    expect(chk.body.approved).toContain('design')
    expect(chk.body.missing).toEqual([])
    expect(chk.body.pass).toBe(true)
  })

  // Fixture 3 (MG-SEC4 preserved): a NON-owner token (dave) may NOT fill the design
  // seat -- no seat-spoof. The design requirement cannot be forged by any token
  // that does not own the design seat.
  it('a non-owner token (dave) may NOT record reviewer=design -> 403 (MG-SEC4)', async () => {
    const r = await approve('design', daveId)
    expect(r.status).toBe(403)
    expect(r.body.error).toMatch(/dave.*design|token identity/)
  })

  it('a non-owner token (chad) may NOT record reviewer=design -> 403 (MG-SEC4)', async () => {
    expect((await approve('design', chadId)).status).toBe(403)
  })

  // Fixture 4 (fillable, not a dead-end, but genuinely required): a ui_touched PR
  // with thor+dave only STAYS missing the design seat -- it is still required. The
  // seat is no longer unfillable (the owner CAN fill it per fixture 2), but absent
  // that approval the gate correctly blocks.
  it('a ui_touched PR with NO design approval stays missing the design seat', async () => {
    stubPr({ files: ['src/web/public/app.css'] })
    expect((await approve('thor', thorId)).status).toBe(201)
    expect((await approve('dave', daveId)).status).toBe(201)
    const chk = await call('GET', '/api/gate/check?pr=' + PR)
    expect(chk.body.required).toContain('design')
    expect(chk.body.ui_touched).toBe(true)
    expect(chk.body.missing).toEqual(['design'])
    expect(chk.body.pass).toBe(false)
  })

  // The owner mapping does not weaken admin relay: an operator token may still
  // relay the design seat (author-deferral parity with the other seats).
  it('operator/admin token may relay the design seat', async () => {
    expect((await approve('design', operatorId)).status).toBe(201)
  })
})

describe('POST /api/gate/approve -- MG-SEC5: self-approval block', () => {
  const PR = 250

  function approve(reviewer: string, identity?: AgentIdentity) {
    return call('POST', '/api/gate/approve', { pr_number: PR, head_sha: SHA_A, reviewer, verdict: 'approved' }, identity)
  }

  beforeEach(() => {
    // Record dave as the PR author
    insertPrAuthor(getDb(), PR, 'dave', 1750000000)
  })

  it('blocks dave from approving his own PR (MG-SEC5)', async () => {
    const r = await approve('dave', daveId)
    expect(r.status).toBe(403)
    expect(r.body.error).toMatch(/self.approval|author/)
  })

  it('allows thor to approve a dave-authored PR (different agent)', async () => {
    const r = await approve('thor', thorId)
    expect(r.status).toBe(201)
  })

  it('operator/admin can relay dave-seat for a dave-authored PR (author-deferral)', async () => {
    const r = await approve('dave', operatorId)
    expect(r.status).toBe(201)
  })

  it('no DB record + GitHub returns null (non-fleet author) -> passes (not a fleet agent commit)', async () => {
    // PR 9999 has no author record; GitHub says the commit author is not a fleet agent
    // (e.g. Boss/Dominik committing from a personal email) -> no block.
    __setGateAuthorFetcher(async () => null)
    const r = await call('POST', '/api/gate/approve', { pr_number: 9999, head_sha: SHA_A, reviewer: 'dave', verdict: 'approved' }, daveId)
    expect(r.status).toBe(201)
  })

  afterEach(() => __resetGateAuthorFetcher())
})

describe('POST /api/gate/approve -- MG-SEC5 fail-closed: GitHub author fallback (card b1120e4b)', () => {
  const PR = 251

  afterEach(() => __resetGateAuthorFetcher())

  it('AC-2: blocks self-approval when no DB row but GitHub returns reviewer as author', async () => {
    // No insertPrAuthor -> gate_pr_authors is empty for PR 251
    __setGateAuthorFetcher(async () => 'dave')
    const r = await call('POST', '/api/gate/approve',
      { pr_number: PR, head_sha: SHA_A, reviewer: 'dave', verdict: 'approved' }, daveId)
    expect(r.status).toBe(403)
    expect(r.body.error).toMatch(/self.approval|author/)
  })

  it('AC-2: allows approval when no DB row and GitHub returns a different author', async () => {
    __setGateAuthorFetcher(async () => 'thor')
    const r = await call('POST', '/api/gate/approve',
      { pr_number: PR, head_sha: SHA_A, reviewer: 'dave', verdict: 'approved' }, daveId)
    expect(r.status).toBe(201)
  })

  it('AC-3: blocks approval when no DB row and GitHub fetch throws', async () => {
    __setGateAuthorFetcher(async () => { throw new Error('GitHub unreachable') })
    const r = await call('POST', '/api/gate/approve',
      { pr_number: PR, head_sha: SHA_A, reviewer: 'dave', verdict: 'approved' }, daveId)
    expect(r.status).toBe(403)
    expect(r.body.error).toMatch(/cannot verify|fail.closed|MG-SEC5/i)
  })

  it('AC-4: DB row present with matching author -> still blocked (unchanged path)', async () => {
    insertPrAuthor(getDb(), PR, 'dave', 1750000000)
    // authorFetcher never called when DB row exists
    __setGateAuthorFetcher(async () => { throw new Error('should not be called') })
    const r = await call('POST', '/api/gate/approve',
      { pr_number: PR, head_sha: SHA_A, reviewer: 'dave', verdict: 'approved' }, daveId)
    expect(r.status).toBe(403)
  })

  it('AC-2: GitHub returns null (non-fleet commit email) -> no block', async () => {
    __setGateAuthorFetcher(async () => null)
    const r = await call('POST', '/api/gate/approve',
      { pr_number: PR, head_sha: SHA_A, reviewer: 'dave', verdict: 'approved' }, daveId)
    expect(r.status).toBe(201)
  })
})

// F1 realtime (card 513b8fd6): a recorded approval broadcasts a thin-notify
// 'gate' event so the dashboard refreshes the gate panel live. ID-ONLY -- the
// frame carries pr_number + verdict action, NEVER the note/sha/reviewer content
// (Trap-2 egress posture: the SSE is a refetch trigger, not a content channel).
describe('POST /api/gate/approve emits a thin-notify gate event (F1, card 513b8fd6)', () => {
  let seen: DashboardEvent[]
  let off: () => void
  beforeEach(() => {
    seen = []
    off = subscribeDashboardEvents((e) => seen.push(e))
  })
  afterEach(() => off())

  it('a successful approval emits exactly one gate event keyed by pr_number', async () => {
    const r = await call('POST', '/api/gate/approve', {
      pr_number: 207, head_sha: SHA_A, reviewer: 'dave', verdict: 'approved', note: 'looks good',
    })
    expect(r.status).toBe(201)
    const gateEvents = seen.filter((e) => e.type === 'gate')
    expect(gateEvents).toHaveLength(1)
    expect(gateEvents[0]).toEqual({ type: 'gate', id: '207', action: 'approved' })
  })

  it('the frame carries NO content (no note/sha/reviewer) -- egress-safe', async () => {
    // Use SHA_A (matching prFetcher stub) so the approval is recorded; the test
    // checks the SSE frame does NOT leak the note/sha/reviewer content.
    await call('POST', '/api/gate/approve', {
      pr_number: 208, head_sha: SHA_A, reviewer: 'chad', verdict: 'blocked', note: 'secret detail',
    })
    const gate = seen.find((e) => e.type === 'gate')!
    const serialized = JSON.stringify(gate)
    expect(serialized).not.toContain('secret detail')
    expect(serialized).not.toContain(SHA_A)
    expect(serialized).not.toContain('chad')
    // Only the three thin-notify keys exist.
    expect(Object.keys(gate).sort()).toEqual(['action', 'id', 'type'])
  })

  it('a rejected (400) approval emits NO gate event', async () => {
    const r = await call('POST', '/api/gate/approve', { pr_number: 0, head_sha: SHA_A, reviewer: 'dave', verdict: 'approved' })
    expect(r.status).toBe(400)
    expect(seen.filter((e) => e.type === 'gate')).toHaveLength(0)
  })
})

describe('POST /api/gate/approve -- live head_sha validation (card 0be66e13)', () => {
  it('accepts an approval when head_sha matches the live PR head', async () => {
    // stubPr already sets headSha to SHA_A; call also sends SHA_A -> match
    const r = await call('POST', '/api/gate/approve', {
      pr_number: 42, head_sha: SHA_A, reviewer: 'thor', verdict: 'approved',
    })
    expect(r.status).toBe(201)
  })

  it('rejects with 409 when head_sha does not match the live PR head', async () => {
    // Live PR head is SHA_B; caller supplies SHA_A -> mismatch
    __setGatePrFetcher(async () => ({ headSha: SHA_B, files: [] }))
    const r = await call('POST', '/api/gate/approve', {
      pr_number: 42, head_sha: SHA_A, reviewer: 'thor', verdict: 'approved',
    })
    expect(r.status).toBe(409)
    expect(r.body.error).toMatch(/head SHA mismatch/)
    expect(r.body.live_head_sha).toBe(SHA_B)
  })

  it('the 409 body includes the live_head_sha so the caller can retry with the correct SHA', async () => {
    const LIVE = 'c'.repeat(40)
    __setGatePrFetcher(async () => ({ headSha: LIVE, files: [] }))
    const r = await call('POST', '/api/gate/approve', {
      pr_number: 42, head_sha: SHA_A, reviewer: 'dave', verdict: 'approved',
    })
    expect(r.status).toBe(409)
    expect(r.body.live_head_sha).toBe(LIVE)
  })

  it('allows the approval (fail-open) when the GitHub fetch throws -- network failure must not block review', async () => {
    __setGatePrFetcher(async () => { throw new Error('GitHub API unavailable') })
    const r = await call('POST', '/api/gate/approve', {
      pr_number: 42, head_sha: SHA_A, reviewer: 'chad', verdict: 'approved',
    })
    expect(r.status).toBe(201)
  })
})

describe('POST /api/gate/hold + POST /api/gate/release-hold (card dea65d8e)', () => {
  it('operator can place a hold on a PR', async () => {
    const r = await call('POST', '/api/gate/hold', { pr_number: 42, reason: 'pending sec review' }, operatorId)
    expect(r.status).toBe(201)
    expect(r.body.pr_number).toBe(42)
    expect(r.body.reason).toBe('pending sec review')
  })

  it('per-agent token cannot place a hold (operator scope required)', async () => {
    const r = await call('POST', '/api/gate/hold', { pr_number: 42, reason: 'hold' }, daveId)
    expect(r.status).toBe(403)
  })

  it('missing pr_number returns 400', async () => {
    const r = await call('POST', '/api/gate/hold', { reason: 'hold' }, operatorId)
    expect(r.status).toBe(400)
  })

  it('missing reason returns 400', async () => {
    const r = await call('POST', '/api/gate/hold', { pr_number: 42 }, operatorId)
    expect(r.status).toBe(400)
  })

  it('operator can release a hold', async () => {
    await call('POST', '/api/gate/hold', { pr_number: 42, reason: 'pending' }, operatorId)
    const r = await call('POST', '/api/gate/release-hold', { pr_number: 42 }, operatorId)
    expect(r.status).toBe(200)
    expect(r.body.released).toBe(true)
  })

  it('release-hold with no active hold returns released=false', async () => {
    const r = await call('POST', '/api/gate/release-hold', { pr_number: 999 }, operatorId)
    expect(r.status).toBe(200)
    expect(r.body.released).toBe(false)
  })

  it('per-agent token cannot release a hold (operator scope required)', async () => {
    const r = await call('POST', '/api/gate/release-hold', { pr_number: 42 }, daveId)
    expect(r.status).toBe(403)
  })
})

describe('POST /api/gate/approve -- reviewed_code flag (card 0139ef0b)', () => {
  it('reviewed_code:true is accepted and stored (201)', async () => {
    const r = await call('POST', '/api/gate/approve', {
      pr_number: 42, head_sha: SHA_A, reviewer: 'dave', verdict: 'approved', reviewed_code: true,
    })
    expect(r.status).toBe(201)
    expect(r.body.reviewed_code).toBe(true)
  })

  it('reviewed_code:false is accepted and stored (201)', async () => {
    const r = await call('POST', '/api/gate/approve', {
      pr_number: 42, head_sha: SHA_A, reviewer: 'dave', verdict: 'approved', reviewed_code: false,
    })
    expect(r.status).toBe(201)
    expect(r.body.reviewed_code).toBe(false)
  })

  it('reviewed_code absent -> 201 (soft warning, not blocking)', async () => {
    const r = await call('POST', '/api/gate/approve', {
      pr_number: 42, head_sha: SHA_A, reviewer: 'dave', verdict: 'approved',
    })
    expect(r.status).toBe(201)
    expect(r.body.reviewed_code).toBeNull()
  })

  it('reviewed_code:null -> 201 (treated as not supplied)', async () => {
    const r = await call('POST', '/api/gate/approve', {
      pr_number: 42, head_sha: SHA_A, reviewer: 'dave', verdict: 'approved', reviewed_code: null,
    })
    expect(r.status).toBe(201)
    expect(r.body.reviewed_code).toBeNull()
  })
})
