import { describe, it, expect, afterEach } from 'vitest'
import {
  isValidSha,
  isValidReviewer,
  isValidVerdict,
  isPositiveInt,
  isSecuritySensitivePath,
  isUiSurfacePath,
  requiredReviewers,
  requiredSeatsForRisk,
  getQaSeat,
  getDesignSeat,
  applyAuthorRecusal,
  evaluateApprovals,
  detectProxyRecordPattern,
  runGateCheck,
  type ApprovalRow,
  type GateCheckDeps,
  type DiffRisk,
} from '../web/gate-check.js'

const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)

describe('input validation (MG-AC1)', () => {
  it('isValidSha requires exactly 40 hex chars', () => {
    expect(isValidSha(SHA_A)).toBe(true)
    expect(isValidSha('abc123')).toBe(false) // 12-char truncation rejected
    expect(isValidSha('A'.repeat(40))).toBe(false) // uppercase is not [0-9a-f]
    expect(isValidSha('g'.repeat(40))).toBe(false) // non-hex
    expect(isValidSha(123)).toBe(false)
    expect(isValidSha(undefined)).toBe(false)
  })

  it('isValidReviewer accepts thor/dave/chad/design, REJECTS retired gauge', () => {
    expect(isValidReviewer('thor')).toBe(true)
    expect(isValidReviewer('gauge')).toBe(false) // retired agent, removed from allowlist (card 4e3fb9f6)
    expect(isValidReviewer('dave')).toBe(true)
    expect(isValidReviewer('chad')).toBe(true)
    expect(isValidReviewer('design')).toBe(true)
    expect(isValidReviewer('alice')).toBe(false)
    expect(isValidReviewer('')).toBe(false)
  })

  it('isValidVerdict accepts only approved/blocked', () => {
    expect(isValidVerdict('approved')).toBe(true)
    expect(isValidVerdict('blocked')).toBe(true)
    expect(isValidVerdict('rejected')).toBe(false)
  })

  it('isPositiveInt rejects zero, negatives, and non-integers', () => {
    expect(isPositiveInt(207)).toBe(true)
    expect(isPositiveInt(0)).toBe(false)
    expect(isPositiveInt(-1)).toBe(false)
    expect(isPositiveInt(1.5)).toBe(false)
    expect(isPositiveInt('5')).toBe(false)
  })
})

describe('isSecuritySensitivePath (MG-AC4)', () => {
  it('matches scripts/hooks/** and src/mcp/**', () => {
    expect(isSecuritySensitivePath('scripts/hooks/guardrail-ask-first.py')).toBe(true)
    expect(isSecuritySensitivePath('scripts/hooks/guardrail-permission-rules.py')).toBe(true)
    expect(isSecuritySensitivePath('src/mcp/server.ts')).toBe(true)
  })

  it('matches the exact safety files', () => {
    expect(isSecuritySensitivePath('src/aidefence-guard.ts')).toBe(true)
    expect(isSecuritySensitivePath('src/prompt-safety.ts')).toBe(true)
    expect(isSecuritySensitivePath('src/team-trust.ts')).toBe(true)
  })

  it('matches dotenv, guardrail, oauth, credential anywhere', () => {
    expect(isSecuritySensitivePath('agents/claudia/.env')).toBe(true)
    expect(isSecuritySensitivePath('agents/claudia/.env.local')).toBe(true)
    expect(isSecuritySensitivePath('src/web/oauth-helper.ts')).toBe(true)
    expect(isSecuritySensitivePath('src/credential-core.ts')).toBe(true)
    expect(isSecuritySensitivePath('scripts/guardrail-check.sh')).toBe(true)
  })

  it('matches token* only in auth/secret/store context (Thor non-blocker #3)', () => {
    expect(isSecuritySensitivePath('store/token-expiry.ts')).toBe(true)
    expect(isSecuritySensitivePath('src/auth/token-refresh.ts')).toBe(true)
    expect(isSecuritySensitivePath('src/secret/token.ts')).toBe(true)
    // token-shaped name with no auth/secret/store context -> NOT security
    expect(isSecuritySensitivePath('src/web/tokenizer.ts')).toBe(false)
  })

  it('does not match ordinary source files', () => {
    expect(isSecuritySensitivePath('src/db.ts')).toBe(false)
    expect(isSecuritySensitivePath('src/web/kanban.ts')).toBe(false)
    expect(isSecuritySensitivePath('')).toBe(false)
  })

  // Gate self-protection (card 88eb6120, Chad FLAG[medium]): the enforcer must
  // guard the enforcer. A PR that touches the gate's own code or its operative
  // skill must require Chad, else a future gate-weakening change would bypass
  // security review -- the same blind spot class as #206.
  it('matches the gate enforcement modules and skill (card 88eb6120)', () => {
    expect(isSecuritySensitivePath('src/web/gate-check.ts')).toBe(true)
    expect(isSecuritySensitivePath('src/web/gate-db.ts')).toBe(true)
    expect(isSecuritySensitivePath('src/web/github-pr.ts')).toBe(true)
    expect(isSecuritySensitivePath('src/web/routes/gate.ts')).toBe(true)
    expect(isSecuritySensitivePath('seed-skills/fleet-pr-merge-gate/SKILL.md')).toBe(true)
  })

  // Codetree change-impact arg-injection surface (card b8e014a4, Thor flag on
  // PR#259/139b5434). Adversarial fixtures: the guard + the git-exec sink must
  // be caught (false-negative guard); the pure impact-logic module that carries
  // neither must NOT be caught (false-positive guard).
  it('matches the codetree git-ref guard and exec sink (card b8e014a4)', () => {
    expect(isSecuritySensitivePath('src/web/routes/codetree.ts')).toBe(true)
    expect(isSecuritySensitivePath('src/web/codetree-impact-io.ts')).toBe(true)
  })

  it('does NOT match the pure codetree impact logic (no guard, no exec)', () => {
    // codetree-impact.ts builds the report from injected deps -- no DIFF_REF_RE,
    // no execFileSync -- so it stays 2-way; over-broadening would dilute the gate.
    expect(isSecuritySensitivePath('src/web/codetree-impact.ts')).toBe(false)
    expect(isSecuritySensitivePath('src/web/routes/kanban.ts')).toBe(false)
  })

  // GitHub endpoint modules carry PAT egress + gate enforcement -- a PR touching
  // them must require Chad review (card cfb10d14, Thor MINOR from PR#230).
  it('matches github-merge.ts and routes/github.ts (card cfb10d14)', () => {
    expect(isSecuritySensitivePath('src/web/github-merge.ts')).toBe(true)
    expect(isSecuritySensitivePath('src/web/routes/github.ts')).toBe(true)
  })

  // Auth/credential modules not caught by keyword patterns (card 9839f503, Chad scope-bővítés).
  // dashboard-auth.ts: rotateDashboardToken + rotateSessionSecret (no 'token/auth' in path).
  // agent-identity-binding.ts: all auth-gate logic (decideMemoryMutation, enforceFromBinding...).
  // agent-token-registry.ts: per-agent token minting -- 'token' in name but not in auth/secret/store path.
  // routes/admin.ts: credential-invalidation endpoint (rotate token + kick sessions).
  it('matches auth/admin modules missing from keyword patterns (card 9839f503)', () => {
    expect(isSecuritySensitivePath('src/web/dashboard-auth.ts')).toBe(true)
    expect(isSecuritySensitivePath('src/web/agent-identity-binding.ts')).toBe(true)
    expect(isSecuritySensitivePath('src/web/agent-token-registry.ts')).toBe(true)
    expect(isSecuritySensitivePath('src/web/routes/admin.ts')).toBe(true)
  })

  // Analytics OAuth/egress surface (card 8de7e55a, PR#335 gap): src/analytics/
  // holds the OAuth token store (tokens.ts) + scopes (scopes.ts) + the external
  // egress clients (youtube.ts, twitch.ts) that call third-party APIs with those
  // credentials. The keyword patterns MISS them: 'analytics' has no auth/secret/
  // store substring, so tokens.ts fails the token-qualifier and scopes.ts has no
  // matching keyword at all -- so PR#335 (analytics/tokens.ts, scopes.ts) merged
  // without an auto-required Chad. Directory-rooted trigger (like scripts/hooks/,
  // src/mcp/) is the conservative umbrella: the whole module is credential+egress.
  it('matches the src/analytics/** OAuth token/scope + egress clients (card 8de7e55a)', () => {
    expect(isSecuritySensitivePath('src/analytics/tokens.ts')).toBe(true)
    expect(isSecuritySensitivePath('src/analytics/scopes.ts')).toBe(true)
    expect(isSecuritySensitivePath('src/analytics/youtube.ts')).toBe(true)
    expect(isSecuritySensitivePath('src/analytics/twitch.ts')).toBe(true)
    expect(isSecuritySensitivePath('src/analytics/pull.ts')).toBe(true)
  })

  // False-positive guard: the auth-gated analytics READ route serves aggregated
  // data and carries no credential handling -- it merged 2-way (thor+dave) as
  // PR#371. It lives under src/web/routes/, NOT src/analytics/, so the dir-root
  // trigger must NOT catch it (over-broadening would dilute the gate).
  it('does NOT match the auth-gated analytics read route (routes/analytics.ts stays 2-way)', () => {
    expect(isSecuritySensitivePath('src/web/routes/analytics.ts')).toBe(false)
    expect(isSecuritySensitivePath('src/__tests__/analytics-labels.test.ts')).toBe(false)
  })

  // Security-defining config (card ca22e3dc): files that establish the permission
  // floor for agents. PR #549 (ffcfedc3) demonstrated the gap: templates/profiles/
  // defines the deny-list provisioned to every new agent of that role, yet touched
  // templates/profiles/default.json without auto-requiring Chad.
  //
  // Principle: any file that defines which Bash/Read/Write operations agents are
  // denied fleet-wide must require security review. False-positive policy is the
  // same as elsewhere -- a false positive only adds a harmless Chad requirement.
  it('matches templates/profiles/ permission-floor definitions (card ca22e3dc)', () => {
    expect(isSecuritySensitivePath('templates/profiles/default.json')).toBe(true)
    expect(isSecuritySensitivePath('templates/profiles/developer-senior.json')).toBe(true)
    expect(isSecuritySensitivePath('templates/profiles/developer-junior.json')).toBe(true)
    expect(isSecuritySensitivePath('templates/profiles/researcher.json')).toBe(true)
  })

  it('matches templates/settings.json.template (deny-rules + hook defaults, card ca22e3dc)', () => {
    expect(isSecuritySensitivePath('templates/settings.json.template')).toBe(true)
  })

  it('matches src/web/public-paths.ts (auth-bypass control, card ca22e3dc)', () => {
    expect(isSecuritySensitivePath('src/web/public-paths.ts')).toBe(true)
  })

  it('matches seed-config/autonomy-config.json (locked autonomy levels, card ca22e3dc)', () => {
    expect(isSecuritySensitivePath('seed-config/autonomy-config.json')).toBe(true)
  })

  it('does NOT match non-permission templates/ files (false-positive guard, card ca22e3dc)', () => {
    // CLAUDE.md.template and SOUL.md.template define agent persona/behavior, not deny-lists.
    expect(isSecuritySensitivePath('templates/CLAUDE.md.template')).toBe(false)
    expect(isSecuritySensitivePath('templates/SOUL.md.template')).toBe(false)
    // scheduled-tasks/ holds cron task definitions, not permission policies.
    expect(isSecuritySensitivePath('templates/scheduled-tasks/morning-briefing.json')).toBe(false)
    // agent-categories.json classifies agents by role, does not define deny-lists.
    expect(isSecuritySensitivePath('seed-config/agent-categories.json')).toBe(false)
  })

  // INV13 (card f6dd4297): scripts/autopilot/** must auto-require Chad. PR#883 was
  // the triggering incident -- risky_content.py merged without a Chad-required seat
  // because none of the keyword patterns (guardrail/oauth/credential/token) matched
  // and scripts/hooks/ only covers the hooks subdirectory. The entire autopilot
  // module carries classifier and halt-notification code; weakening it is a security
  // change and must require Chad review.
  it('matches scripts/autopilot/** (INV13, card f6dd4297)', () => {
    // The exact file that triggered the gap (PR#883).
    expect(isSecuritySensitivePath('scripts/autopilot/risky_content.py')).toBe(true)
    // Other autopilot module files: classifier, tick driver, halt consumer, canary.
    expect(isSecuritySensitivePath('scripts/autopilot/classify.py')).toBe(true)
    expect(isSecuritySensitivePath('scripts/autopilot/tick.py')).toBe(true)
    expect(isSecuritySensitivePath('scripts/autopilot/notify-halt.py')).toBe(true)
    expect(isSecuritySensitivePath('scripts/autopilot/canary.py')).toBe(true)
    // Test suite files in the directory are also covered (conservative umbrella).
    expect(isSecuritySensitivePath('scripts/autopilot/test_canary.py')).toBe(true)
    expect(isSecuritySensitivePath('scripts/autopilot/test_throttle.py')).toBe(true)
  })

  it('does NOT match autopilot-prefixed scripts outside the directory (false-positive guard, INV13)', () => {
    // scripts/autopilot-throttle-buster-sim.sh is a helper at the scripts/ root,
    // NOT in the scripts/autopilot/ directory -- it must not trigger the Chad seat.
    expect(isSecuritySensitivePath('scripts/autopilot-throttle-buster-sim.sh')).toBe(false)
    // A hypothetical future scripts/autopilot-something/ sibling directory.
    expect(isSecuritySensitivePath('scripts/autopilot-v2/foo.py')).toBe(false)
  })
})

describe('runGateCheck requires chad for a gate-code PR (card 88eb6120)', () => {
  it('a PR touching gate-check.ts pulls chad into the required set', async () => {
    const result = await runGateCheck(601, {
      fetchPr: async () => ({ headSha: 'a'.repeat(40), files: ['src/web/gate-check.ts'] }),
      readApprovals: () => [],
      hasActiveOverride: () => false,
    })
    expect(result.required).toEqual(['thor', 'dave', 'chad'])
    expect(result.missing).toContain('chad')
    expect(result.pass).toBe(false)
  })

  it('a PR touching routes/codetree.ts pulls chad into the required set (card b8e014a4)', async () => {
    const result = await runGateCheck(602, {
      fetchPr: async () => ({ headSha: 'b'.repeat(40), files: ['src/web/routes/codetree.ts'] }),
      readApprovals: () => [],
      hasActiveOverride: () => false,
    })
    expect(result.required).toEqual(['thor', 'dave', 'chad'])
    expect(result.missing).toContain('chad')
    expect(result.pass).toBe(false)
  })

  it('a PR touching src/analytics/ OAuth code pulls chad into the required set (card 8de7e55a)', async () => {
    const result = await runGateCheck(603, {
      fetchPr: async () => ({ headSha: 'c'.repeat(40), files: ['src/analytics/tokens.ts', 'src/analytics/scopes.ts'] }),
      readApprovals: () => [],
      hasActiveOverride: () => false,
    })
    expect(result.required).toEqual(['thor', 'dave', 'chad'])
    expect(result.missing).toContain('chad')
    expect(result.pass).toBe(false)
  })
})

describe('getQaSeat / GATE_QA_SEAT env', () => {
  afterEach(() => { delete process.env.GATE_QA_SEAT })

  it('defaults to thor when env is unset', () => {
    delete process.env.GATE_QA_SEAT
    expect(getQaSeat()).toBe('thor')
  })

  it('ignores retired gauge as GATE_QA_SEAT and falls back to thor', () => {
    process.env.GATE_QA_SEAT = 'gauge'
    expect(getQaSeat()).toBe('thor') // gauge no longer allowlisted (card 4e3fb9f6)
  })

  it('falls back to thor when GATE_QA_SEAT is not a valid reviewer', () => {
    process.env.GATE_QA_SEAT = 'alice'
    expect(getQaSeat()).toBe('thor')
  })
})

// Design-seat owner resolution (card b77c9a31). The `design` required seat is a
// literal seat TOKEN; the LIVE AGENT that may fill it is getDesignSeat(). Mirrors
// getQaSeat: allowlist-guarded, GATE_DESIGN_SEAT env override, default thor (the
// agent-config owner). It must NEVER resolve to a non-live/unfillable value --
// in particular never to the 'design' literal itself (that is the dead-end this
// card fixes) nor to a non-allowlisted agent.
describe('getDesignSeat / GATE_DESIGN_SEAT env (card b77c9a31)', () => {
  afterEach(() => { delete process.env.GATE_DESIGN_SEAT })

  it('defaults to the live owner thor when env is unset', () => {
    delete process.env.GATE_DESIGN_SEAT
    expect(getDesignSeat()).toBe('thor')
  })

  it('honors an allowlisted live reviewer override (GATE_DESIGN_SEAT=chad)', () => {
    process.env.GATE_DESIGN_SEAT = 'chad'
    expect(getDesignSeat()).toBe('chad')
  })

  it('rejects a non-allowlisted GATE_DESIGN_SEAT and falls back to thor', () => {
    process.env.GATE_DESIGN_SEAT = 'alice'
    expect(getDesignSeat()).toBe('thor')
  })

  it('NEVER resolves to the unfillable design literal (fail-safe to thor)', () => {
    process.env.GATE_DESIGN_SEAT = 'design'
    expect(getDesignSeat()).toBe('thor')
  })

  it('ignores the retired gauge agent and falls back to thor', () => {
    process.env.GATE_DESIGN_SEAT = 'gauge'
    expect(getDesignSeat()).toBe('thor')
  })
})

describe('requiredReviewers (MG-AC4)', () => {
  afterEach(() => { delete process.env.GATE_QA_SEAT })

  it('is thor+dave for a non-security PR (default QA seat)', () => {
    expect(requiredReviewers(false)).toEqual(['thor', 'dave'])
  })
  it('adds chad for a security PR (default QA seat)', () => {
    expect(requiredReviewers(true)).toEqual(['thor', 'dave', 'chad'])
  })
  it('falls back to thor QA seat when GATE_QA_SEAT=gauge (retired, not allowlisted)', () => {
    process.env.GATE_QA_SEAT = 'gauge'
    expect(requiredReviewers(false)).toEqual(['thor', 'dave'])
    expect(requiredReviewers(true)).toEqual(['thor', 'dave', 'chad'])
  })
})

function approval(reviewer: string, verdict: string, recorded_at = 1): ApprovalRow {
  return { reviewer, verdict, recorded_at }
}

describe('evaluateApprovals (MG-AC3, MG-SEC3, MG-SEC6)', () => {
  it('passes when all required reviewers approved and none blocked', () => {
    const r = evaluateApprovals([approval('thor', 'approved'), approval('dave', 'approved')], ['thor', 'dave'])
    expect(r.pass).toBe(true)
    expect(r.missing).toEqual([])
    expect(r.blocked).toEqual([])
  })

  it('fails with the missing list when a required reviewer is absent', () => {
    const r = evaluateApprovals([approval('thor', 'approved')], ['thor', 'dave'])
    expect(r.pass).toBe(false)
    expect(r.missing).toEqual(['dave'])
  })

  // Latest-wins per reviewer (card e48ad18c, Thor PR#467 finding): the row with
  // the highest id (last in the array, since readApprovals orders by recorded_at
  // ASC, id ASC) determines the effective verdict. Two directions required by the
  // card -- both must be covered.
  it('latest-wins: approve -> block -> approve = approved (card e48ad18c)', () => {
    const r = evaluateApprovals(
      [approval('dave', 'approved', 1), approval('dave', 'blocked', 2), approval('dave', 'approved', 3)],
      ['thor', 'dave'],
    )
    expect(r.blocked).toEqual([])
    expect(r.approved).toContain('dave')
    expect(r.pass).toBe(false) // thor still missing
  })

  it('latest-wins: approve -> block = blocked (card e48ad18c)', () => {
    const r = evaluateApprovals(
      [approval('dave', 'approved', 1), approval('dave', 'blocked', 2)],
      ['thor', 'dave'],
    )
    expect(r.blocked).toEqual(['dave'])
    expect(r.approved).not.toContain('dave')
    expect(r.pass).toBe(false)
  })

  it('latest-wins: block -> approve = approved (rescind; card e48ad18c)', () => {
    const r = evaluateApprovals(
      [approval('thor', 'blocked', 1), approval('thor', 'approved', 2)],
      ['thor', 'dave'],
    )
    expect(r.blocked).toEqual([])
    expect(r.approved).toContain('thor')
    expect(r.pass).toBe(false) // dave still missing
  })

  it('distinct reviewers: three thor approvals do not satisfy a three-sided gate (MG-SEC6)', () => {
    const r = evaluateApprovals(
      [approval('thor', 'approved', 1), approval('thor', 'approved', 2), approval('thor', 'approved', 3)],
      ['thor', 'dave', 'chad'],
    )
    expect(r.approved).toEqual(['thor'])
    expect(r.missing).toEqual(['dave', 'chad'])
    expect(r.pass).toBe(false)
  })

  it('extra approvals from a non-required reviewer are harmless (edge case)', () => {
    const r = evaluateApprovals(
      [approval('thor', 'approved'), approval('dave', 'approved'), approval('chad', 'approved')],
      ['thor', 'dave'],
    )
    expect(r.pass).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// detectProxyRecordPattern (card bb86cfa5)
// ---------------------------------------------------------------------------
describe('detectProxyRecordPattern (card bb86cfa5)', () => {
  // A: batch proxy -- 2 seats recorded within 1 second (automated batch)
  it('detects when 2 approved seats are recorded within the window (batch proxy)', () => {
    const r = detectProxyRecordPattern([
      approval('thor', 'approved', 1000),
      approval('dave', 'approved', 1001),
    ])
    expect(r.detected).toBe(true)
    expect(r.spread_seconds).toBe(1)
    expect(r.seat_count).toBe(2)
  })

  // B: FP-bypass -- 2 seats spread more than 1 hour apart (genuine independent reviews)
  it('NOT detected when approved seats are spread > windowSeconds apart', () => {
    const r = detectProxyRecordPattern([
      approval('thor', 'approved', 1000),
      approval('dave', 'approved', 1000 + 3600), // 1 hour later
    ])
    expect(r.detected).toBe(false)
    expect(r.spread_seconds).toBe(3600)
    expect(r.seat_count).toBe(2)
  })

  // C: single seat -- cannot be proxy-batch by definition
  it('NOT detected with only 1 approved seat', () => {
    const r = detectProxyRecordPattern([approval('thor', 'approved', 1000)])
    expect(r.detected).toBe(false)
    expect(r.seat_count).toBe(1)
  })

  // D: no seats
  it('NOT detected with empty approvals', () => {
    const r = detectProxyRecordPattern([])
    expect(r.detected).toBe(false)
    expect(r.seat_count).toBe(0)
  })

  // E: blocked seat not counted -- only approved seats evaluated
  it('blocked seats are excluded: 1 approved + 1 blocked = seat_count 1 = not detected', () => {
    const r = detectProxyRecordPattern([
      approval('thor', 'approved', 1000),
      approval('dave', 'blocked', 1001),
    ])
    expect(r.detected).toBe(false)
    expect(r.seat_count).toBe(1)
  })

  // F: 3 seats all within window -- detected
  it('3 approved seats all within window → detected', () => {
    const r = detectProxyRecordPattern([
      approval('thor', 'approved', 1000),
      approval('dave', 'approved', 1005),
      approval('chad', 'approved', 1008),
    ])
    expect(r.detected).toBe(true)
    expect(r.spread_seconds).toBe(8)
    expect(r.seat_count).toBe(3)
  })

  // G: custom window -- respects override
  it('respects a custom windowSeconds override', () => {
    const r = detectProxyRecordPattern(
      [approval('thor', 'approved', 1000), approval('dave', 'approved', 1045)],
      60,
    )
    expect(r.detected).toBe(true) // 45s < 60s window
    const r2 = detectProxyRecordPattern(
      [approval('thor', 'approved', 1000), approval('dave', 'approved', 1045)],
      30,
    )
    expect(r2.detected).toBe(false) // 45s >= 30s window
  })

  // H: approve-then-block rescind (net-approved, card 5790f343) -- a reviewer who
  // approves then blocks the SAME sha has a net block; they must NOT count as a
  // seat, so a lone genuine approver cannot be inflated into a 2-seat batch proxy.
  it('excludes a reviewer who approved then blocked the same sha (net-approved)', () => {
    const r = detectProxyRecordPattern([
      approval('thor', 'approved', 1000),
      approval('dave', 'approved', 1001),
      approval('dave', 'blocked', 1002), // dave rescinds -> net blocked
    ])
    expect(r.seat_count).toBe(1) // only thor is a net-approved seat
    expect(r.detected).toBe(false) // single seat cannot be batch-proxy
  })

  // I: distinct-reviewer dedup (MG-SEC6) -- duplicate approved rows from one
  // reviewer collapse to a single seat (latest approved time wins), so repeated
  // self-records cannot manufacture a 2-seat window.
  it('dedupes multiple approved rows from the same reviewer to one seat', () => {
    const r = detectProxyRecordPattern([
      approval('thor', 'approved', 1000),
      approval('thor', 'approved', 1001),
    ])
    expect(r.seat_count).toBe(1)
    expect(r.detected).toBe(false)
  })
})

// runGateCheck: proxy_record_warning is advisory (card bb86cfa5)
describe('runGateCheck proxy_record_warning advisory (card bb86cfa5)', () => {
  // Warning fires but pass is unaffected -- the advisory field must not block.
  it('proxy_record_warning.detected does NOT affect pass', async () => {
    // Both seats recorded within 1 second (batch pattern) -- but gate still passes.
    const r = await runGateCheck(207, deps({
      files: ['src/db.ts'],
      approvals: [approval('thor', 'approved', 1000), approval('dave', 'approved', 1001)],
    }))
    expect(r.proxy_record_warning.detected).toBe(true)
    expect(r.pass).toBe(true) // advisory only, does not block
  })

  // No warning when seats are spread apart.
  it('proxy_record_warning not detected when seats spread > window', async () => {
    const r = await runGateCheck(207, deps({
      files: ['src/db.ts'],
      approvals: [approval('thor', 'approved', 1000), approval('dave', 'approved', 4600)],
    }))
    expect(r.proxy_record_warning.detected).toBe(false)
    expect(r.pass).toBe(true)
  })
})

// Stub GitHub fetch + DB reads so runGateCheck is exercised without network/db.
function deps(over: Partial<GateCheckDeps> & { headSha?: string; files?: string[]; labels?: string[]; approvals?: ApprovalRow[]; override?: boolean }): GateCheckDeps {
  return {
    fetchPr: async () => ({ headSha: over.headSha ?? SHA_A, files: over.files ?? [], labels: over.labels }),
    readApprovals: over.readApprovals ?? (() => over.approvals ?? []),
    hasActiveOverride: over.hasActiveOverride ?? (() => over.override ?? false),
    readAuthor: over.readAuthor,
  }
}

describe('runGateCheck (MG-AC3, MG-AC6 staleness, MG-AC7 override)', () => {
  it('passes a non-security PR with thor+dave approved on the live sha', async () => {
    const r = await runGateCheck(207, deps({ files: ['src/db.ts'], approvals: [approval('thor', 'approved'), approval('dave', 'approved')] }))
    expect(r.required).toEqual(['thor', 'dave'])
    expect(r.pass).toBe(true)
    expect(r.head_sha).toBe(SHA_A)
  })

  it('requires chad for a security PR', async () => {
    const r = await runGateCheck(207, deps({ files: ['scripts/hooks/guardrail-x.py'], approvals: [approval('thor', 'approved'), approval('dave', 'approved')] }))
    expect(r.required).toEqual(['thor', 'dave', 'chad'])
    expect(r.missing).toEqual(['chad'])
    expect(r.pass).toBe(false)
  })

  it('stale approvals on an old sha do not count for the new sha (MG-AC6)', async () => {
    // Approvals exist for SHA_A, but the live head is SHA_B -> readApprovals(SHA_B) returns nothing.
    const readApprovals = (_pr: number, sha: string): ApprovalRow[] =>
      sha === SHA_A ? [approval('thor', 'approved'), approval('dave', 'approved')] : []
    const r = await runGateCheck(207, deps({ headSha: SHA_B, files: ['src/db.ts'], readApprovals }))
    expect(r.head_sha).toBe(SHA_B)
    expect(r.missing).toEqual(['thor', 'dave'])
    expect(r.pass).toBe(false)
  })

  it('an active override forces pass=true while still reporting missing (MG-AC7)', async () => {
    const r = await runGateCheck(207, deps({ files: ['src/db.ts'], approvals: [], override: true }))
    expect(r.override_active).toBe(true)
    expect(r.pass).toBe(true)
    expect(r.missing).toEqual(['thor', 'dave']) // transparency: still reported
  })
})

// ---------------------------------------------------------------------------
// Author recusal (card 46de122b). The author of a PR cannot fill their own gate
// seat (MG-SEC5 self-approval block), so a hard requirement deadlocks the merge.
// applyAuthorRecusal removes a reviewer-author from `required` and promotes the
// backup seat (chad) -- but only when that preserves coverage and >=2 seats.
// ---------------------------------------------------------------------------
describe('applyAuthorRecusal (card 46de122b)', () => {
  it('non-security: dave-authored -> [thor, chad] (chad promoted)', () => {
    const r = applyAuthorRecusal(['thor', 'dave'], 'dave')
    expect(r.required).toEqual(['thor', 'chad'])
    expect(r.recused).toEqual(['dave'])
  })

  it('non-security: thor-authored -> [dave, chad]', () => {
    const r = applyAuthorRecusal(['thor', 'dave'], 'thor')
    expect(r.required).toEqual(['dave', 'chad'])
    expect(r.recused).toEqual(['thor'])
  })

  it('non-security: chad-authored -> unchanged (chad not in required)', () => {
    const r = applyAuthorRecusal(['thor', 'dave'], 'chad')
    expect(r.required).toEqual(['thor', 'dave'])
    expect(r.recused).toEqual([])
  })

  it('security: dave-authored -> [thor, chad] (chad already present, dave removed)', () => {
    const r = applyAuthorRecusal(['thor', 'dave', 'chad'], 'dave')
    expect(r.required).toEqual(['thor', 'chad'])
    expect(r.recused).toEqual(['dave'])
  })

  it('security: thor-authored -> [dave, chad]', () => {
    const r = applyAuthorRecusal(['thor', 'dave', 'chad'], 'thor')
    expect(r.required).toEqual(['dave', 'chad'])
    expect(r.recused).toEqual(['thor'])
  })

  // RED-TEAM FIX (attack #2): a chad-authored SECURITY PR must NOT recuse chad,
  // or the sole security seat vanishes and the PR could pass with zero security
  // review (#206 class). Keep chad required -> it stays unfillable-by-chad ->
  // the gate blocks until an operator relay records a real security approval.
  it('security: chad-authored -> chad STAYS required (no security bypass)', () => {
    const r = applyAuthorRecusal(['thor', 'dave', 'chad'], 'chad')
    expect(r.required).toEqual(['thor', 'dave', 'chad'])
    expect(r.recused).toEqual([])
  })

  it('fail-safe: null author -> identity (unchanged required)', () => {
    const r = applyAuthorRecusal(['thor', 'dave'], null)
    expect(r.required).toEqual(['thor', 'dave'])
    expect(r.recused).toEqual([])
  })

  it('fail-safe: a non-reviewer author (marveen) does not alter required', () => {
    const r = applyAuthorRecusal(['thor', 'dave'], 'marveen')
    expect(r.required).toEqual(['thor', 'dave'])
    expect(r.recused).toEqual([])
  })

  it('never yields fewer than 2 distinct required reviewers', () => {
    for (const base of [['thor', 'dave'], ['thor', 'dave', 'chad']] as const) {
      for (const author of ['thor', 'dave', 'chad', 'marveen', null]) {
        const r = applyAuthorRecusal([...base], author)
        expect(new Set(r.required).size).toBeGreaterThanOrEqual(2)
      }
    }
  })
})

describe('runGateCheck author recusal integration (card 46de122b)', () => {
  it('dave-authored non-security PR passes on thor+chad (dave recused, chad promoted)', async () => {
    const r = await runGateCheck(701, deps({
      files: ['src/db.ts'],
      approvals: [approval('thor', 'approved'), approval('chad', 'approved')],
      readAuthor: () => 'dave',
    }))
    expect(r.required).toEqual(['thor', 'chad'])
    expect(r.recused).toEqual(['dave'])
    expect(r.author).toBe('dave')
    expect(r.pass).toBe(true)
  })

  it('dave-authored non-security PR with only thor -> missing chad, blocked', async () => {
    const r = await runGateCheck(702, deps({
      files: ['src/db.ts'],
      approvals: [approval('thor', 'approved')],
      readAuthor: () => 'dave',
    }))
    expect(r.required).toEqual(['thor', 'chad'])
    expect(r.missing).toEqual(['chad'])
    expect(r.pass).toBe(false)
  })

  // RED-TEAM FIX (attack #2): a chad-authored security PR with thor+dave (but no
  // security seat) must NOT pass -- chad stays required and missing.
  it('chad-authored security PR does NOT pass on thor+dave (security seat unfilled)', async () => {
    const r = await runGateCheck(703, deps({
      files: ['scripts/hooks/guardrail-x.py'],
      approvals: [approval('thor', 'approved'), approval('dave', 'approved')],
      readAuthor: () => 'chad',
    }))
    expect(r.required).toEqual(['thor', 'dave', 'chad'])
    expect(r.missing).toEqual(['chad'])
    expect(r.pass).toBe(false)
  })

  // RED-TEAM #4: fail-safe -- no readAuthor dep (null author) behaves exactly as
  // pre-change: required stays [thor,dave], no recusal, no observability noise.
  it('fail-safe: omitted readAuthor -> today behavior (no recusal)', async () => {
    const r = await runGateCheck(704, deps({
      files: ['src/db.ts'],
      approvals: [approval('thor', 'approved'), approval('dave', 'approved')],
    }))
    expect(r.required).toEqual(['thor', 'dave'])
    expect(r.recused).toEqual([])
    expect(r.author).toBeNull()
    expect(r.pass).toBe(true)
  })

  // RED-TEAM #5: a recused reviewer who nonetheless posted a `blocked` verdict must
  // STILL fail the gate (blocked-stickiness is independent of the required set).
  it('a recused author with a stale blocked row still fails the gate', async () => {
    const r = await runGateCheck(705, deps({
      files: ['src/db.ts'],
      approvals: [approval('thor', 'approved'), approval('chad', 'approved'), approval('dave', 'blocked')],
      readAuthor: () => 'dave',
    }))
    expect(r.recused).toEqual(['dave'])
    expect(r.blocked).toEqual(['dave'])
    expect(r.pass).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// UX/UI design-review leg (card 99d18f95, §8.5 fixtures). The design seat is
// strictly ADDITIVE: appended to the required set for UI-touching PRs, never
// substituting an existing seat (thor/dave/chad/content-tags all preserved).
// ---------------------------------------------------------------------------

function noRisk(): DiffRisk { return { tags: [], level: 'low', unknown: false } }
function highRisk(): DiffRisk { return { tags: ['security'], level: 'high', unknown: false } }

describe('isUiSurfacePath (card 99d18f95)', () => {
  it('matches dashboard-new/** (SPA, all extensions)', () => {
    expect(isUiSurfacePath('dashboard-new/src/panels/Graph.tsx')).toBe(true)
    expect(isUiSurfacePath('dashboard-new/index.html')).toBe(true)
    expect(isUiSurfacePath('dashboard-new/src/styles/main.css')).toBe(true)
  })

  it('matches src/web/public/** static assets', () => {
    expect(isUiSurfacePath('src/web/public/logo.svg')).toBe(true)
    expect(isUiSurfacePath('src/web/public/styles.css')).toBe(true)
  })

  it('matches src/web/**/*.html served templates', () => {
    expect(isUiSurfacePath('src/web/views/index.html')).toBe(true)
    expect(isUiSurfacePath('src/web/templates/panel.html')).toBe(true)
  })

  it('matches **/*.css and **/*.scss anywhere in the tree', () => {
    expect(isUiSurfacePath('src/web/main.css')).toBe(true)
    expect(isUiSurfacePath('src/styles/tokens.scss')).toBe(true)
    expect(isUiSurfacePath('agents/theme.css')).toBe(true)
  })

  it('does NOT match backend/infra files (false-positive guard)', () => {
    expect(isUiSurfacePath('src/db.ts')).toBe(false)
    expect(isUiSurfacePath('src/web/gate-check.ts')).toBe(false)
    expect(isUiSurfacePath('src/web/routes/kanban.ts')).toBe(false)
    expect(isUiSurfacePath('scripts/hooks/guardrail.py')).toBe(false)
    expect(isUiSurfacePath('')).toBe(false)
  })
})

describe('requiredSeatsForRisk with uiTouched (card 99d18f95)', () => {
  afterEach(() => { delete process.env.GATE_QA_SEAT })

  // §8.5 (i) UI diff adds design seat
  it('adds design for a UI-touching low-risk PR', () => {
    expect(requiredSeatsForRisk(noRisk(), true)).toEqual(['thor', 'dave', 'design'])
  })

  // §8.5 (ii) Non-UI diff does NOT add design seat
  it('does NOT add design for a non-UI PR', () => {
    expect(requiredSeatsForRisk(noRisk(), false)).toEqual(['thor', 'dave'])
    expect(requiredSeatsForRisk(noRisk())).toEqual(['thor', 'dave'])
  })

  // §8.5 (iii) ux-review label override adds design seat
  it('adds design when hasUxReviewLabel is true, even without UI-touching files', () => {
    expect(requiredSeatsForRisk(noRisk(), false, true)).toEqual(['thor', 'dave', 'design'])
  })

  // §8.5 (iv) Additive invariant: design NEVER removes thor/dave/chad
  it('additive invariant: high-risk UI PR has thor+dave+chad+design', () => {
    const result = requiredSeatsForRisk(highRisk(), true)
    expect(result).toContain('thor')
    expect(result).toContain('dave')
    expect(result).toContain('chad')
    expect(result).toContain('design')
    expect(result.length).toBe(4)
  })

  it('additive invariant: low-risk UI PR has thor+dave+design, chad is NOT added', () => {
    const result = requiredSeatsForRisk(noRisk(), true)
    expect(result).toContain('thor')
    expect(result).toContain('dave')
    expect(result).toContain('design')
    expect(result).not.toContain('chad')
  })
})

describe('runGateCheck design-seat integration (card 99d18f95)', () => {
  // §8.5 (i) UI diff adds design seat
  it('a UI-touching PR requires the design seat', async () => {
    const r = await runGateCheck(801, deps({ files: ['dashboard-new/src/panels/Graph.tsx'] }))
    expect(r.required).toContain('design')
    expect(r.ui_touched).toBe(true)
    expect(r.missing).toContain('design')
    expect(r.pass).toBe(false)
  })

  // §8.5 (ii) Non-UI PR does NOT add design seat
  it('a non-UI PR does NOT require the design seat', async () => {
    const r = await runGateCheck(802, deps({
      files: ['src/db.ts'],
      approvals: [approval('thor', 'approved'), approval('dave', 'approved')],
    }))
    expect(r.required).not.toContain('design')
    expect(r.ui_touched).toBe(false)
    expect(r.pass).toBe(true)
  })

  // §8.5 (iii) ux-review label override adds design seat
  it('ux-review label adds design seat even without UI-touching files', async () => {
    const r = await runGateCheck(803, deps({
      files: ['src/web/routes/kanban.ts'],
      labels: ['ux-review'],
    }))
    expect(r.required).toContain('design')
    expect(r.ui_touched).toBe(true)
    expect(r.missing).toContain('design')
    expect(r.pass).toBe(false)
  })

  // §8.5 (iv) Additive invariant: UI security PR has all four seats
  it('additive invariant: UI-touching security PR requires thor+dave+chad+design', async () => {
    const r = await runGateCheck(804, deps({
      files: ['dashboard-new/src/App.tsx', 'scripts/hooks/guardrail-x.py'],
    }))
    expect(r.required).toContain('thor')
    expect(r.required).toContain('dave')
    expect(r.required).toContain('chad')
    expect(r.required).toContain('design')
    expect(r.required.length).toBe(4)
    expect(r.ui_touched).toBe(true)
    expect(r.pass).toBe(false)
  })

  // §8.5 (v-a) design BLOCK holds merge
  it('design BLOCK holds merge (pass=false)', async () => {
    const r = await runGateCheck(805, deps({
      files: ['dashboard-new/src/panels/Graph.tsx'],
      approvals: [
        approval('thor', 'approved'),
        approval('dave', 'approved'),
        approval('design', 'blocked'),
      ],
    }))
    expect(r.blocked).toContain('design')
    expect(r.pass).toBe(false)
  })

  // §8.5 (v-b) design PASS fills seat -- all seats met = pass
  it('design PASS fills seat; all seats met = pass=true', async () => {
    const r = await runGateCheck(806, deps({
      files: ['dashboard-new/src/panels/Graph.tsx'],
      approvals: [
        approval('thor', 'approved'),
        approval('dave', 'approved'),
        approval('design', 'approved'),
      ],
    }))
    expect(r.approved).toContain('design')
    expect(r.missing).toEqual([])
    expect(r.pass).toBe(true)
  })
})
