// Mechanical merge-gate enforcement -- HTTP routes (/api/gate/*).
//
// MG-SEC4 ENFORCED (card db9bc192, C-BIND): reviewer identity is now bound to
// the per-agent Bearer token. A per-agent token may only record its OWN
// approval; it cannot forge Thor's or Chad's sign-off. Admin/operator tokens
// retain relay capability (NoA fills Dave-seat on author-deferral PRs).
// Prior to C-BIND, reviewer was advisory (caller-supplied, not verified):
// the PR #206 incident (stale approval merged before Dave signed off) was
// prevented by the head.sha re-verify at merge time (MG-AC6/MG-SEC5), but
// self-approval impersonation remained possible. C-BIND closes that gap.
//
// See store/specs/merge-gate-enforcement.md (card fa11eb63).

import { logger } from '../../logger.js'
import { readBody, json } from '../http-helpers.js'
import { getDb } from '../../db.js'
import { emitDashboardEvent } from '../../event-bus.js'
import type { RouteContext } from './types.js'
import {
  GATE_REVIEWERS,
  isValidSha,
  isValidReviewer,
  isValidVerdict,
  isValidCiStatus,
  isPositiveInt,
  isGateCiRequired,
  resolveCiStatus,
  getDesignSeat,
  runGateCheck,
  computeDriftNotifications,
  isSuspiciousShaPrefixCollision,
  type GithubPrInfo,
} from '../gate-check.js'
import {
  insertApproval,
  readApprovals,
  readValidSeats,
  insertOverride,
  hasActiveOverride,
  consumeOverride,
  readPrAuthor,
  insertCiRun,
  readLatestCiRun,
  readGateHistory,
  recordInvalidation,
  insertPrRisk,
  readApprovedSeatsByPr,
  recordDriftNotified,
  wasDriftNotified,
  insertHold,
  releaseHold,
} from '../gate-db.js'
import { createAgentMessage } from '../../db.js'
import { MAIN_AGENT_ID } from '../../config.js'
import { hasScope, ADMIN_SCOPE } from '../agent-token-registry.js'
import { fetchPrInfo, fetchPrAuthorAgentId } from '../github-pr.js'
import { runDeployVerify } from '../deploy-verify.js'

// The GitHub PR reader is the only network dependency; injectable so route
// tests run without hitting the API (mirrors codetree's rebuild-runner seam).
let prFetcher: (pr: number) => Promise<GithubPrInfo> = fetchPrInfo
export function __setGatePrFetcher(fn: (pr: number) => Promise<GithubPrInfo>): void {
  prFetcher = fn
}

// MG-SEC5 fail-closed author fallback (card b1120e4b): if gate_pr_authors has no
// row, the approve endpoint falls back to GitHub to verify the commit author.
// Injectable for tests to avoid real network calls.
let authorFetcher: (pr: number) => Promise<string | null> = fetchPrAuthorAgentId
export function __setGateAuthorFetcher(fn: (pr: number) => Promise<string | null>): void {
  authorFetcher = fn
}
export function __resetGateAuthorFetcher(): void {
  authorFetcher = fetchPrAuthorAgentId
}

// The independent CI runner identity (card 0c166e48). Only this agent's token
// (or an admin/operator relay) may post a CI run, so the author cannot self-post.
const CI_RUNNER = 'buster'

function nowEpoch(): number {
  return Math.floor(Date.now() / 1000)
}

async function parseJsonBody(req: RouteContext['req']): Promise<Record<string, unknown> | null> {
  try {
    const raw = (await readBody(req)).toString('utf-8')
    if (!raw.trim()) return {}
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

export async function tryHandleGate(ctx: RouteContext): Promise<boolean> {
  const { req, res, path, method, url } = ctx

  if (!path.startsWith('/api/gate/')) return false

  // MG-SEC3 -- append-only: no mutation API for gate state. Any DELETE/PATCH on
  // a gate resource is rejected before it can reach a handler.
  if (method === 'DELETE' || method === 'PATCH') {
    json(res, { error: 'gate state is append-only; DELETE/PATCH not allowed' }, 405)
    return true
  }

  // MG-AC2 -- record a reviewer verdict.
  if (path === '/api/gate/approve' && method === 'POST') {
    const body = await parseJsonBody(req)
    if (!body) {
      json(res, { error: 'invalid JSON body' }, 400)
      return true
    }
    const { pr_number, head_sha, reviewer, verdict } = body
    if (!isPositiveInt(pr_number)) {
      json(res, { error: 'pr_number must be a positive integer' }, 400)
      return true
    }
    if (!isValidSha(head_sha)) {
      json(res, { error: 'head_sha must be exactly 40 hex characters' }, 400)
      return true
    }
    if (!isValidReviewer(reviewer)) {
      // Message derived from the allowlist so it never desyncs (card 08ea0772).
      const allowed = GATE_REVIEWERS.map((r) => `'${r}'`).join(', ')
      json(res, { error: `reviewer must be one of ${allowed}` }, 400)
      return true
    }
    // MG-SEC4 BLOCK (card db9bc192, C-BIND): a per-agent token may only record
    // its OWN approval. Admin/operator tokens may relay any reviewer (e.g. NoA
    // filling Dave-seat on author-deferral PRs). Absent identity (unit tests
    // using the route directly without auth middleware) is treated as admin.
    //
    // Design-seat binding (card b77c9a31): the `design` required seat is a literal
    // seat TOKEN, not an agent-id -- no per-agent token has agentId==='design', so
    // under the plain reviewer==token rule it was UNFILLABLE and every ui_touched
    // PR dead-ended. The LIVE owner of the design seat (getDesignSeat(), thor by
    // default) may record the design approval with their OWN token. This does NOT
    // weaken MG-SEC4: the binding still requires identity==owner for the design
    // seat, so a NON-owner token (e.g. dave) still cannot fill/spoof it.
    const { identity } = ctx
    if (identity && identity.source !== 'operator' && !hasScope(identity.scopes, ADMIN_SCOPE)) {
      const ownsDesignSeat = reviewer === 'design' && identity.agentId === getDesignSeat()
      if (identity.agentId !== reviewer && !ownsDesignSeat) {
        logger.warn(
          { tokenAgent: identity.agentId, reviewer },
          'Gate reviewer binding: token/reviewer mismatch rejected (MG-SEC4)',
        )
        json(res, { error: `token identity (${identity.agentId}) may not record approval as ${reviewer}` }, 403)
        return true
      }
    }
    // MG-SEC5: self-approval block (card ec818352 + b1120e4b). A per-agent token may
    // not record its own approval on a PR it authored. Admin/operator tokens bypass
    // (author-deferral relay: NoA fills Dave-seat for Dave-authored PRs).
    // Fail-closed (card b1120e4b): if no DB row, fall back to GitHub API to verify
    // the commit author. If GitHub fails -> block (uncertain state). If GitHub
    // returns null (non-fleet commit email) -> no block.
    if (identity && identity.source !== 'operator' && !hasScope(identity.scopes, ADMIN_SCOPE)) {
      let prAuthor = readPrAuthor(getDb(), pr_number)
      if (prAuthor === null) {
        try {
          prAuthor = await authorFetcher(pr_number)
        } catch (err) {
          logger.warn(
            { agent: identity.agentId, pr: pr_number, err },
            'MG-SEC5 fail-closed: GitHub author fetch failed, blocking approval',
          )
          json(res, { error: 'self-approval check: cannot verify PR author (MG-SEC5 fail-closed)' }, 403)
          return true
        }
      }
      if (prAuthor != null && identity.agentId === prAuthor) {
        logger.warn(
          { agent: identity.agentId, pr: pr_number },
          'Gate self-approval blocked (MG-SEC5): reviewer is PR author',
        )
        json(res, { error: `self-approval blocked: ${identity.agentId} is the PR author (MG-SEC5)` }, 403)
        return true
      }
    }

    if (!isValidVerdict(verdict)) {
      json(res, { error: "verdict must be one of 'approved', 'blocked'" }, 400)
      return true
    }
    // Card 0be66e13: validate head_sha against the live PR head before recording.
    // Storing a ghost SHA (a sha that was never the live head) produces misleading
    // audit records and silently corrupts the gate board.
    // Fail-open on GitHub fetch failure: network unavailability must not block
    // legitimate reviews (the gate check at merge time validates the live head
    // independently).
    try {
      const prInfo = await prFetcher(pr_number)
      if (head_sha !== prInfo.headSha) {
        logger.warn(
          { pr: pr_number, supplied: head_sha, live: prInfo.headSha },
          'gate approve: head SHA mismatch -- supplied sha not live head (card 0be66e13)',
        )
        json(res, {
          error: 'head SHA mismatch: PR head has moved since you checked -- re-verify before approving',
          live_head_sha: prInfo.headSha,
        }, 409)
        return true
      }
    } catch (err) {
      logger.warn({ pr: pr_number, err }, 'gate approve: live head fetch failed, allowing approval (fail-open)')
    }
    // recorded_by is derived from the authenticated token identity (card 413a6b56).
    // Body-supplied values are ignored: the ledger must reflect who actually called
    // the endpoint, not who the caller claims to be. Absent identity (unit tests or
    // pre-auth paths) falls back to 'unknown'.
    const recordedBy = identity?.agentId ?? 'unknown'
    const note = typeof body['note'] === 'string' ? (body['note'] as string) : null
    // Card 0139ef0b: optional reviewed_code flag. NULL = not supplied; we log a soft
    // warning (Option A: honour-system with teeth) but do not block the approval.
    const reviewedCode =
      body['reviewed_code'] === true ? true
      : body['reviewed_code'] === false ? false
      : null
    if (reviewedCode === null) {
      logger.warn(
        { pr: pr_number, reviewer },
        'gate approve: reviewed_code not supplied -- reviewer did not attest code review (card 0139ef0b)',
      )
    }
    const row = insertApproval(
      getDb(),
      { pr_number, head_sha, reviewer, verdict, recorded_by: recordedBy, note, reviewed_code: reviewedCode },
      nowEpoch(),
    )
    // F1 realtime (card 513b8fd6): broadcast a thin-notify gate event so the
    // dashboard refreshes its gate panel live. ID-ONLY -- pr_number + verdict
    // action, never the note/sha/reviewer content (Trap-2: the SSE frame is a
    // refetch trigger, not a content channel). Mirrors the kanban/board emits.
    emitDashboardEvent({ type: 'gate', id: String(pr_number), action: verdict })
    json(res, row, 201)
    return true
  }

  // Card 0c166e48 -- independent pre-gate CI post (Buster-CI). IDENTITY-BOUND:
  // only Buster's own token may post a CI run (admin/operator tokens may relay).
  // This is the load-bearing property: a PR author cannot forge their own CI
  // PASS, so the CI signal is genuinely independent of the author.
  if (path === '/api/gate/ci' && method === 'POST') {
    const body = await parseJsonBody(req)
    if (!body) {
      json(res, { error: 'invalid JSON body' }, 400)
      return true
    }
    const { pr_number, head_sha, status } = body
    if (!isPositiveInt(pr_number)) {
      json(res, { error: 'pr_number must be a positive integer' }, 400)
      return true
    }
    if (!isValidSha(head_sha)) {
      json(res, { error: 'head_sha must be exactly 40 hex characters' }, 400)
      return true
    }
    if (!isValidCiStatus(status)) {
      json(res, { error: "status must be one of 'pass', 'fail'" }, 400)
      return true
    }
    // Identity binding: a per-agent token may only post as the CI runner
    // (buster). Admin/operator tokens may relay. Absent identity (unit tests
    // without auth middleware) is treated as admin.
    const { identity } = ctx
    if (identity && identity.source !== 'operator' && !hasScope(identity.scopes, ADMIN_SCOPE)) {
      if (identity.agentId !== CI_RUNNER) {
        logger.warn(
          { tokenAgent: identity.agentId },
          'Gate CI post binding: only the CI runner (buster) may post (rejected)',
        )
        json(res, { error: `token identity (${identity.agentId}) may not post a CI run; only ${CI_RUNNER} may` }, 403)
        return true
      }
    }
    const num = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) ? v : null)
    // recorded_by from authenticated identity (card 413a6b56 consistency, PR #552 follow-up).
    const recordedBy = identity?.agentId ?? CI_RUNNER
    const note = typeof body['note'] === 'string' ? (body['note'] as string) : null
    const row = insertCiRun(
      getDb(),
      {
        pr_number,
        head_sha,
        status,
        tsc_ok: num(body['tsc_ok']),
        tests_pass: num(body['tests_pass']),
        tests_fail: num(body['tests_fail']),
        diff_files: num(body['diff_files']),
        insertions: num(body['insertions']),
        deletions: num(body['deletions']),
        recorded_by: recordedBy,
        note,
      },
      nowEpoch(),
    )
    json(res, row, 201)
    return true
  }

  // MG-AC3 / MG-AC6 -- preflight gate check against the live head.sha.
  if (path === '/api/gate/check' && method === 'GET') {
    const prRaw = url.searchParams.get('pr')
    const pr = prRaw != null ? Number(prRaw) : NaN
    if (!isPositiveInt(pr)) {
      json(res, { error: 'pr query parameter must be a positive integer' }, 400)
      return true
    }
    const db = getDb()
    try {
      const result = await runGateCheck(pr, {
        fetchPr: prFetcher,
        readApprovals: (p, sha) => readValidSeats(db, p, sha),
        hasActiveOverride: (p, sha) => hasActiveOverride(db, p, sha),
        // Card 0c166e48: independent CI status for the live head, gated by the
        // GATE_CI_REQUIRED rollout flag (default off = observability only).
        ciStatus: (p, sha) => resolveCiStatus(readLatestCiRun(db, p, sha)),
        ciRequired: isGateCiRequired(),
        // Author recusal (card 46de122b): the preflight must show the same
        // recusal-adjusted required set the merge route enforces, so an agent
        // that preflights /api/gate/check sees the identical pass decision.
        readAuthor: (p) => readPrAuthor(db, p),
      })
      // Card 66cf63ed: record the derived-risk intake snapshot (OBSERVABILITY
      // ONLY -- never read back by enforcement). Wrapped so an advisory-write
      // failure can never break the gate check response.
      try {
        insertPrRisk(
          db,
          {
            pr_number: pr,
            head_sha: result.head_sha,
            risk_tags: result.risk_tags.join(','),
            risk_level: result.risk_level,
            risk_unknown: result.risk_unknown ? 1 : 0,
            recorded_by: ctx.identity?.agentId ?? 'gate-check',
          },
          nowEpoch(),
        )
      } catch (riskErr) {
        logger.warn({ pr, err: riskErr }, 'gate check: risk intake write failed (non-fatal)')
      }
      // Card 1d1a856e: SHA-drift auto-notify. After every live-head check, find
      // reviewers who approved a stale SHA and notify them exactly once. This is
      // OBSERVABILITY ONLY -- it does not alter the gate result. Wrapped so any
      // failure (message write or dedup insert) cannot change the HTTP response.
      try {
        const allSeats = readApprovedSeatsByPr(db, pr)
        const drifted = computeDriftNotifications(allSeats, result.head_sha)
        const now = nowEpoch()
        for (const { reviewer, old_sha } of drifted) {
          if (!wasDriftNotified(db, pr, old_sha, result.head_sha, reviewer)) {
            // Card 7659af50: emit the FULL 40-hex SHAs (old_sha is a real approved
            // seat head_sha, result.head_sha is the live head). The previous
            // .slice(0, 8) truncation could render two DISTINCT heads with an
            // identical 8-char prefix as a self-refuting "X -> X" message.
            createAgentMessage(
              'gate',
              reviewer,
              `PR #${pr}: your approval on ${old_sha} was invalidated by a new commit (${result.head_sha}). Please re-review.`,
              false,
              'high',
              null,
            )
            recordDriftNotified(db, pr, old_sha, result.head_sha, reviewer, now)
          }
          // Card 7659af50: grinding-detect. Two DISTINCT full SHAs that share an
          // 8-hex leading prefix are a SHA-prefix-collision signature. In our
          // threat model only fleet-PAT agents can push, so this is almost always
          // a benign generator/data artifact -- but it is self-refuting in any
          // truncated display, so surface a SECURITY ALERT to the main agent for
          // review. Dedup via the shared drift table keyed on (pr, old_sha,
          // new_sha) with reviewer=MAIN_AGENT_ID -> one alert per distinct (pr, old, new).
          if (
            isSuspiciousShaPrefixCollision(old_sha, result.head_sha) &&
            !wasDriftNotified(db, pr, old_sha, result.head_sha, MAIN_AGENT_ID)
          ) {
            createAgentMessage(
              'gate',
              MAIN_AGENT_ID,
              `SECURITY ALERT (gate drift): PR #${pr} reviewer ${reviewer} approved ${old_sha}, but the live head is ${result.head_sha}. These two DISTINCT head SHAs share an 8-hex prefix (SHA-prefix-grinding signature). Given the fleet-PAT-only threat model this is most likely a generator/data artifact, but surfaced for review.`,
              false,
              'high',
              null,
            )
            recordDriftNotified(db, pr, old_sha, result.head_sha, MAIN_AGENT_ID, now)
          }
        }
      } catch (driftErr) {
        logger.warn({ pr, err: driftErr }, 'gate check: drift notify failed (non-fatal)')
      }
      json(res, result)
    } catch (err) {
      json(res, { error: 'gate check failed', detail: err instanceof Error ? err.message : String(err) }, 502)
    }
    return true
  }

  // MG-AC7 -- Boss-level emergency override.
  if (path === '/api/gate/override' && method === 'POST') {
    const { identity } = ctx
    const body = await parseJsonBody(req)
    if (!body) {
      json(res, { error: 'invalid JSON body' }, 400)
      return true
    }
    const { pr_number, head_sha, reason } = body
    if (!isPositiveInt(pr_number)) {
      json(res, { error: 'pr_number must be a positive integer' }, 400)
      return true
    }
    if (!isValidSha(head_sha)) {
      json(res, { error: 'head_sha must be exactly 40 hex characters' }, 400)
      return true
    }
    if (typeof reason !== 'string' || reason.trim().length === 0) {
      json(res, { error: 'reason is required' }, 400)
      return true
    }
    // recorded_by from authenticated identity (card 413a6b56 consistency, PR #552 follow-up).
    const recordedBy = identity?.agentId ?? 'unknown'
    const { id } = insertOverride(getDb(), { pr_number, head_sha, reason, recorded_by: recordedBy }, nowEpoch())
    json(res, { id, active: true }, 201)
    return true
  }

  // MG-AC7 -- consume an override after a successful merge (single-use).
  if (path === '/api/gate/consume-override' && method === 'POST') {
    const body = await parseJsonBody(req)
    if (!body) {
      json(res, { error: 'invalid JSON body' }, 400)
      return true
    }
    const { pr_number, head_sha } = body
    if (!isPositiveInt(pr_number)) {
      json(res, { error: 'pr_number must be a positive integer' }, 400)
      return true
    }
    if (!isValidSha(head_sha)) {
      json(res, { error: 'head_sha must be exactly 40 hex characters' }, 400)
      return true
    }
    const outcome = consumeOverride(getDb(), pr_number, head_sha, nowEpoch())
    if (outcome === 'notfound') {
      json(res, { error: 'no override found for this (pr_number, head_sha)' }, 404)
      return true
    }
    json(res, { consumed: true }, 200)
    return true
  }

  // GET /api/gate/history -- audit log of all gate verdicts (card df917696 part c).
  // Optional ?pr=N to filter by PR; ?limit=N caps results (max 1000, default 100).
  // Append-only source: no prune on gate_approvals; returns the full audit trail.
  if (path === '/api/gate/history' && method === 'GET') {
    const prRaw = url.searchParams.get('pr')
    const limitRaw = url.searchParams.get('limit')
    const pr = prRaw != null ? Number(prRaw) : undefined
    const limit = limitRaw != null ? Number(limitRaw) : undefined
    if (pr !== undefined && !isPositiveInt(pr)) {
      json(res, { error: 'pr query parameter must be a positive integer' }, 400)
      return true
    }
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
      json(res, { error: 'limit must be a positive integer' }, 400)
      return true
    }
    const rows = readGateHistory(getDb(), { pr, limit })
    json(res, { rows, count: rows.length })
    return true
  }

  // Card 2fd80824 -- SHA-drift invalidation: explicitly mark a (pr_number, head_sha)
  // pair as stale so previously-recorded approval seats are excluded from gate
  // status checks going forward. Sends an inter-agent notification to the main
  // agent (MAIN_AGENT_ID) so the orchestrator is aware of the invalidation immediately.
  if (path === '/api/gate/invalidate' && method === 'POST') {
    // MG-SEC7 (card 2fd80824): invalidation is a destructive gate operation --
    // any authenticated agent could otherwise DoS the gate by invalidating all
    // seats on any PR. Admin scope or operator source required.
    const { identity } = ctx
    if (identity && identity.source !== 'operator' && !hasScope(identity.scopes, ADMIN_SCOPE)) {
      json(res, { error: 'admin scope required for /api/gate/invalidate' }, 403)
      return true
    }
    const body = await parseJsonBody(req)
    if (!body) {
      json(res, { error: 'invalid JSON body' }, 400)
      return true
    }
    const { pr_number, head_sha, reason } = body
    if (!isPositiveInt(pr_number)) {
      json(res, { error: 'pr_number must be a positive integer' }, 400)
      return true
    }
    if (!isValidSha(head_sha)) {
      json(res, { error: 'head_sha must be exactly 40 hex characters' }, 400)
      return true
    }
    if (typeof reason !== 'string' || reason.trim().length === 0) {
      json(res, { error: 'reason is required' }, 400)
      return true
    }
    const recordedBy = identity?.agentId ?? 'unknown'
    const row = recordInvalidation(getDb(), { pr_number, head_sha, reason: reason.trim(), recorded_by: recordedBy }, nowEpoch())
    // Notify the orchestrator so it can re-request missing approvals.
    try {
      createAgentMessage(
        'gate',
        MAIN_AGENT_ID,
        `Gate invalidation: PR #${pr_number} SHA ${head_sha.slice(0, 8)} invalidated. Reason: ${reason.trim()}`,
        false,
        'normal',
        null,
      )
    } catch (err) {
      logger.warn({ pr_number, head_sha, err }, 'Gate invalidation: inter-agent notify to marveen failed (non-fatal)')
    }
    emitDashboardEvent({ type: 'gate', id: String(pr_number), action: 'invalidated' })
    json(res, row, 201)
    return true
  }

  // GET /api/gate/verify -- mechanical 4-point deploy-verify (F1-F4).
  // Returns { pass: boolean, score: number, total: 4, checks: { F1..F4 } }.
  // Forge calls this after every deploy instead of interpreting pane output by hand.
  // MG-SEC6 (card 747d60bd): ADMIN_SCOPE required -- the response exposes full
  // fleet topology (session names, watchdog patterns, channel agents, vault ids).
  // Per-agent tokens (non-admin) must not read this snapshot.
  if (path === '/api/gate/verify' && method === 'GET') {
    const { identity } = ctx
    if (identity && identity.source !== 'operator' && !hasScope(identity.scopes, ADMIN_SCOPE)) {
      json(res, { error: 'admin scope required for /api/gate/verify' }, 403)
      return true
    }
    const result = runDeployVerify()
    json(res, result, result.pass ? 200 : 503)
    return true
  }

  // -------------------------------------------------------------------------
  // POST /api/gate/hold {pr_number, reason} -- place a server-side hold (card dea65d8e)
  // POST /api/gate/release-hold {pr_number} -- release an active hold
  // -------------------------------------------------------------------------
  if (path === '/api/gate/hold' && method === 'POST') {
    const { identity: holdIdentity } = ctx
    if (!holdIdentity || (holdIdentity.source !== 'operator' && !hasScope(holdIdentity.scopes, ADMIN_SCOPE))) {
      json(res, { error: 'operator scope required for /api/gate/hold' }, 403)
      return true
    }
    const body = await parseJsonBody(req)
    if (!body) {
      json(res, { error: 'invalid JSON body' }, 400)
      return true
    }
    if (!isPositiveInt(body['pr_number'])) {
      json(res, { error: 'pr_number must be a positive integer' }, 400)
      return true
    }
    if (typeof body['reason'] !== 'string' || !(body['reason'] as string).trim()) {
      json(res, { error: 'reason (non-empty string) is required' }, 400)
      return true
    }
    const row = insertHold(
      getDb(),
      { pr_number: body['pr_number'] as number, reason: (body['reason'] as string).trim(), held_by: holdIdentity.agentId },
      nowEpoch(),
    )
    logger.info({ pr: row.pr_number, reason: row.reason, held_by: row.held_by }, 'gate hold placed')
    json(res, row, 201)
    return true
  }

  if (path === '/api/gate/release-hold' && method === 'POST') {
    const { identity: releaseIdentity } = ctx
    if (!releaseIdentity || (releaseIdentity.source !== 'operator' && !hasScope(releaseIdentity.scopes, ADMIN_SCOPE))) {
      json(res, { error: 'operator scope required for /api/gate/release-hold' }, 403)
      return true
    }
    const body = await parseJsonBody(req)
    if (!body || !isPositiveInt(body['pr_number'])) {
      json(res, { error: 'pr_number must be a positive integer' }, 400)
      return true
    }
    const released = releaseHold(getDb(), body['pr_number'] as number, nowEpoch())
    if (released) {
      logger.info({ pr: body['pr_number'] }, 'gate hold released')
    }
    json(res, { released }, 200)
    return true
  }

  return false
}
