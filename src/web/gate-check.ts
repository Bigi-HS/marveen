// Mechanical merge-gate enforcement -- pure decision logic (no IO).
//
// The fleet's three-sided merge gate (Thor QA + Dave eng + Chad security) was a
// social convention: any agent holding the shared PAT could call the GitHub
// merge API before all reviewers signed off. PR #206 was the proof-of-exploit
// (Chad PASS present, Dave absent, merge succeeded, revert required). This
// module is the brain of the mechanical replacement: given the approval rows for
// a PR's CURRENT head.sha plus the security-sensitivity of the diff, it computes
// whether the merge may proceed. All functions here are pure and side-effect
// free so the load-bearing invariants are exhaustively unit-testable.
//
// See store/specs/merge-gate-enforcement.md (card fa11eb63).

export const GATE_REVIEWERS = ['thor', 'dave', 'chad', 'design'] as const
export type Reviewer = (typeof GATE_REVIEWERS)[number]

// QA seat is normally held by thor. Set GATE_QA_SEAT env to substitute a
// reviewer that is IN the allowlist above, without touching any other reviewer
// logic. getQaSeat only honors an allowlisted seat, so a GATE_QA_SEAT pointing
// at a non-allowlisted value (e.g. the retired gauge agent) falls back to thor.
// The default keeps all existing tests green -- tests that don't set the env
// see 'thor'.
export function getQaSeat(): Reviewer {
  const seat = process.env.GATE_QA_SEAT
  if (seat && (GATE_REVIEWERS as readonly string[]).includes(seat)) {
    return seat as Reviewer
  }
  return 'thor'
}

// Design-seat owner resolution (card b77c9a31). The `design` entry in
// GATE_REVIEWERS is a literal seat TOKEN -- it is NOT an agent-id and no
// per-agent token can be bound to it. Before this function existed, that made the
// seat UNFILLABLE: the required set could contain 'design' but no reviewer==token
// approval (MG-SEC4) could ever satisfy it, so every ui_touched PR dead-ended at
// missing:['design'].
//
// getDesignSeat() resolves the LIVE agent that owns the design seat. Thor owns it
// (agents/thor/agent-config.json scope.owns includes "design-seat"), so the
// default is 'thor'. GATE_DESIGN_SEAT may substitute another seat, but ONLY one
// that is an allowlisted LIVE reviewer -- i.e. a real agent that can hold a token.
// The design literal itself is excluded from the override allowlist (resolving to
// it would reintroduce the dead-end), as is any non-allowlisted / retired agent.
// This mirrors getQaSeat exactly; the one difference is the tighter allowlist
// (live reviewers only, never 'design'). Fail-safe: anything unrecognised ->
// 'thor', never an unfillable value.
export const DESIGN_SEAT_OWNERS: readonly Reviewer[] =
  GATE_REVIEWERS.filter((r) => r !== 'design')

export function getDesignSeat(): Reviewer {
  const seat = process.env.GATE_DESIGN_SEAT
  if (seat && (DESIGN_SEAT_OWNERS as readonly string[]).includes(seat)) {
    return seat as Reviewer
  }
  return 'thor'
}

export const GATE_VERDICTS = ['approved', 'blocked'] as const
export type Verdict = (typeof GATE_VERDICTS)[number]

const SHA_RE = /^[0-9a-f]{40}$/

export function isValidSha(sha: unknown): sha is string {
  return typeof sha === 'string' && SHA_RE.test(sha)
}

export function isValidReviewer(r: unknown): r is Reviewer {
  return typeof r === 'string' && (GATE_REVIEWERS as readonly string[]).includes(r)
}

export function isValidVerdict(v: unknown): v is Verdict {
  return typeof v === 'string' && (GATE_VERDICTS as readonly string[]).includes(v)
}

export function isPositiveInt(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n > 0
}

// ---------------------------------------------------------------------------
// Pre-gate independent CI (Buster-CI) -- card 0c166e48 (D-2/T-2 convergence).
//
// The gate trusts the author's own tsc+vitest output; a lying author or a
// falsely-green fixture slips through and Thor cannot re-run the suite. The fix
// is an INDEPENDENT run: Buster checks the PR head out clean, runs tsc+tests,
// and posts a (pr, head_sha)-scoped PASS/FAIL bundle. The gate, when enforcement
// is enabled, requires a fresh CI PASS in addition to the reviewer seats. The
// bundle is bound to the head.sha, so a rebased head loses its CI PASS exactly
// like it loses its approvals (same-head invariant, reused).
// ---------------------------------------------------------------------------

// The two statuses a CI runner may POST. `none` is DERIVED (no run for this sha)
// and is never a valid posted value.
export const CI_STATUSES = ['pass', 'fail'] as const
export type PostableCiStatus = (typeof CI_STATUSES)[number]
export type CiStatus = PostableCiStatus | 'none'

export function isValidCiStatus(s: unknown): s is PostableCiStatus {
  return typeof s === 'string' && (CI_STATUSES as readonly string[]).includes(s)
}

// Resolve the gate-relevant CI status from the LATEST run for a (pr, sha).
// latest-run-wins: a re-run (e.g. flaky infra) can flip a sha's status, but the
// same sha is the same code so a genuine failure re-runs to fail. Any status
// that is not an explicit `pass` is treated as fail (fail-safe); a missing run
// is `none`.
export function resolveCiStatus(latest: { status: string } | null | undefined): CiStatus {
  if (!latest) return 'none'
  return latest.status === 'pass' ? 'pass' : 'fail'
}

// Safe-rollout flag. Enforcement is OFF by default so shipping this code (and
// the PR that adds it) cannot self-lock before a Buster runner exists: with the
// flag off the CI status is reported for observability but does not affect pass.
// Flip to enforce = separate Boss-GO.
export function isGateCiRequired(env: Record<string, string | undefined> = process.env): boolean {
  const v = env.GATE_CI_REQUIRED
  return v === '1' || v === 'true'
}

// MG-AC4 -- security-PR detection. A PR requires Chad's approval if its diff
// touches any security-sensitive path. The patterns are matched against the
// GitHub `filename` field (a repo-relative POSIX path). Conservative by design:
// a false positive only adds a (harmless) Chad requirement, a false negative
// would let a credential/guardrail change skip security review (the #206 class).
export function isSecuritySensitivePath(filename: string): boolean {
  if (typeof filename !== 'string' || filename.length === 0) return false
  const f = filename.toLowerCase()

  // Directory-rooted patterns: scripts/hooks/**, scripts/autopilot/**, src/mcp/**.
  if (f.startsWith('scripts/hooks/')) return true
  // INV13 (card f6dd4297): the autopilot module (classifier, tick driver, halt
  // consumer, canary registry) carries security-relevant logic; PR#883 merged
  // risky_content.py without an auto-required Chad seat because none of the keyword
  // patterns matched. Conservative umbrella: the whole directory requires Chad.
  if (f.startsWith('scripts/autopilot/')) return true
  if (f.startsWith('src/mcp/')) return true

  // src/analytics/** (card 8de7e55a, PR#335 gap): the analytics module holds the
  // OAuth token store (tokens.ts) + scopes (scopes.ts) + the external egress
  // clients (youtube.ts / twitch.ts) that call third-party APIs with those
  // credentials. The keyword patterns below MISS them -- 'analytics' carries no
  // auth/secret/store substring, so tokens.ts fails the token-qualifier and
  // scopes.ts matches no keyword -- so PR#335 merged its OAuth code without an
  // auto-required Chad. The whole module is credential+egress territory, so a
  // conservative directory-rooted trigger is the right umbrella. NOTE: the
  // auth-gated read route src/web/routes/analytics.ts is deliberately NOT here
  // (pure aggregation, no credential handling -- it stays thor+dave).
  if (f.startsWith('src/analytics/')) return true

  // Exact-file patterns.
  if (f === 'src/aidefence-guard.ts') return true
  if (f === 'src/prompt-safety.ts') return true
  if (f === 'src/team-trust.ts') return true

  // Gate self-protection (card 88eb6120, Chad FLAG[medium]): the merge-gate's
  // OWN enforcement code and its operative skill must themselves require Chad,
  // otherwise a PR that weakens the gate could merge without security review --
  // the enforcer would not guard the enforcer (same blind-spot class as #206).
  if (f === 'src/web/gate-check.ts') return true
  if (f === 'src/web/gate-db.ts') return true
  if (f === 'src/web/github-pr.ts') return true
  if (f === 'src/web/github-merge.ts') return true  // card cfb10d14 (Thor MINOR PR#230)
  if (f === 'src/web/routes/gate.ts') return true
  if (f === 'src/web/routes/github.ts') return true  // card cfb10d14 (Thor MINOR PR#230)
  if (f.startsWith('seed-skills/fleet-pr-merge-gate/')) return true

  // Auth/credential modules not caught by keyword patterns (card 9839f503, Chad scope-bővítés):
  // their names don't contain token/oauth/credential in a qualifying path context yet they
  // carry credential-handling logic that must require Chad review.
  if (f === 'src/web/dashboard-auth.ts') return true          // rotateDashboardToken + rotateSessionSecret
  if (f === 'src/web/agent-identity-binding.ts') return true  // all auth-gate logic (decideMemoryMutation etc.)
  if (f === 'src/web/agent-token-registry.ts') return true    // per-agent token minting/resolution
  if (f === 'src/web/routes/admin.ts') return true            // credential-invalidation endpoints

  // Codetree change-impact surface (card b8e014a4, Thor flag on PR#259/139b5434):
  // a git-revision arg-injection surface (leading-dash ref -> `--output=` arbitrary
  // file write). routes/codetree.ts carries the DIFF_REF_RE validation guard;
  // codetree-impact-io.ts is the execFileSync('git', argv) sink. Weakening EITHER
  // is a security change, so both must auto-require Chad (they carry no
  // token/oauth/credential keyword, so the patterns below miss them).
  if (f === 'src/web/routes/codetree.ts') return true         // DIFF_REF_RE / AGENT_RE validation guard
  if (f === 'src/web/codetree-impact-io.ts') return true      // execFileSync('git', argv) sink

  // Security-defining config (card ca22e3dc): files that establish the permission
  // floor for agents. PR #549 demonstrated the gap: templates/profiles/ defines the
  // deny-list provisioned to every new agent of that role, yet that PR merged without
  // auto-requiring Chad. Principle: any file that can weaken what agents are denied
  // fleet-wide, or that controls which operations bypass auth, must require security
  // review. Conservative by design -- a false positive only adds a harmless Chad seat.
  //
  // templates/profiles/ -- per-role deny-list definitions (default.json,
  //   developer-senior.json, etc.). The whole directory; new profiles auto-covered.
  if (f.startsWith('templates/profiles/')) return true
  // templates/settings.json.template -- fleet-wide default settings with PreCompact
  //   hooks and deny-rules provisioned to every new agent at creation time.
  if (f === 'templates/settings.json.template') return true
  // src/web/public-paths.ts -- defines which API routes bypass the dashboard auth
  //   layer. Weakening it lets unauthenticated callers reach guarded endpoints.
  if (f === 'src/web/public-paths.ts') return true
  // seed-config/autonomy-config.json -- governs which operations agents may perform
  //   without per-step operator approval, including locked=true categories
  //   (payment, data_delete, permission_change).
  if (f === 'seed-config/autonomy-config.json') return true

  const base = f.split('/').pop() ?? f

  // **/.env* -- any dotenv file at any depth.
  if (base.includes('.env')) return true

  // **/guardrail*, **/oauth*, **/credential* -- keyword anywhere in the basename.
  if (base.includes('guardrail') || base.includes('oauth') || base.includes('credential')) return true

  // **/token* but only in an auth/secret/store context (Thor non-blocker #3:
  // qualified to avoid matching unrelated token-shaped names). The qualifier is
  // checked against the FULL path so e.g. store/token-expiry.ts qualifies.
  if (base.includes('token') && (f.includes('auth') || f.includes('secret') || f.includes('store'))) {
    return true
  }

  return false
}

// UX/UI design-review leg trigger (card 99d18f95). A PR is UI-touching if its
// diff includes at least one UI-surface path. Conservative allowlist -- a false
// positive only adds a design seat; a false negative lets a UI change skip design
// review. Extend here as new surface areas are added.
export function isUiSurfacePath(filename: string): boolean {
  if (typeof filename !== 'string' || filename.length === 0) return false
  const f = filename.toLowerCase()
  if (f.startsWith('dashboard-new/')) return true
  if (f.startsWith('src/web/public/')) return true
  if (f.startsWith('src/web/') && f.endsWith('.html')) return true
  if (f.endsWith('.css') || f.endsWith('.scss')) return true
  return false
}

// Required reviewers for a PR: QA-seat + Dave always; Chad added for a
// security-sensitive diff (MG-AC4). The QA seat is normally 'thor' but can be
// overridden via GATE_QA_SEAT env (see getQaSeat()).
export function requiredReviewers(
  securityTouched: boolean,
  uiTouched?: boolean,
  hasUxReviewLabel?: boolean,
): Reviewer[] {
  const qa = getQaSeat()
  const base: Reviewer[] = securityTouched ? [qa, 'dave', 'chad'] : [qa, 'dave']
  if (uiTouched || hasUxReviewLabel) base.push('design')
  return base
}

// ---------------------------------------------------------------------------
// Intake risk-classifier -> derived req-matrix (card 66cf63ed).
//
// Today's req-matrix is deterministic but BINARY: isSecuritySensitivePath over
// the diff -> one bit -> +chad. That bit is blind to risk classes the path
// allowlist cannot see: PR #986 changed scripts/sandbox-down.sh (an `rm -rf`
// footgun) -- under scripts/ but not scripts/hooks/, so securityTouched=false
// and only thor+dave were auto-required; a HUMAN caught the destructive surface.
// This classifier DERIVES the seat-set from the diff with a pure, deterministic
// function ("factory bin job" -- a script writes the matrix, not a human and not
// an LLM). Same diff in -> same matrix out, always.
//
// LOAD-BEARING INVARIANT: strictly additive. For any diff the derived seat-set
// is a SUPERSET of today's requiredReviewers(isSecuritySensitivePath-over-diff);
// it can only ADD seats, never remove one. Proven in the unit tests (pre- AND
// post-recusal). See store/specs/v2-gate-risk-matrix.md.
// ---------------------------------------------------------------------------

export const RISK_TAGS = ['security', 'credential', 'destructive', 'input-parsing', 'exec', 'detector-dod', 'detector-fp-bypass-missing', 'terminal-exec-exposure'] as const
export type Tag = (typeof RISK_TAGS)[number]
export const RISK_LEVELS = ['low', 'medium', 'high'] as const
export type RiskLevel = (typeof RISK_LEVELS)[number]

// Per-file diff slice the classifier consumes. `addedLines` are the '+' hunk
// lines (leading '+' stripped); `patchPresent` is false for binaries / omitted /
// oversized diffs (GitHub drops the patch field) -> content UNKNOWN -> fail-closed.
export interface PrFileDiff {
  filename: string
  addedLines: string[]
  patchPresent: boolean
}

export interface DiffRisk {
  tags: Tag[] // sorted, de-duplicated
  level: RiskLevel
  unknown: boolean
}

// `credential` is reserved for keyword/exact-file secret modules. NOTE it is
// PATH-based, not content-based (Chad obligation c2): a token accidentally
// pasted into an ordinary source file is NOT tagged credential here -- gitleaks /
// the secret-scanner cover that class. This tag is only about which FILES carry
// credential logic (card 9839f503 scope). Run ONLY after isSecuritySensitivePath
// already qualified the path, so it is a pure display sub-classification.
function isCredentialPath(f: string): boolean {
  const lower = f.toLowerCase()
  const base = lower.split('/').pop() ?? lower
  if (base.includes('.env')) return true
  if (base.includes('oauth') || base.includes('credential')) return true
  if (base.includes('token') && (lower.includes('auth') || lower.includes('secret') || lower.includes('store'))) {
    return true
  }
  if (lower === 'src/web/dashboard-auth.ts') return true
  if (lower === 'src/web/agent-token-registry.ts') return true
  return false
}

// Path tags (security | credential) are DERIVED FROM isSecuritySensitivePath
// itself, not a parallel allowlist -- so the {security,credential} union fires
// EXACTLY when isSecuritySensitivePath is true, BY CONSTRUCTION (Chad obligation
// a). The split is a DISPLAY distinction only (both require chad); it can never
// drift a path OUT of the chad-required set.
export function pathTags(filename: string): Tag[] {
  if (!isSecuritySensitivePath(filename)) return []
  return [isCredentialPath(filename) ? 'credential' : 'security']
}

// ---------------------------------------------------------------------------
// detector-dod path flag (card 84b89210).
//
// The `detector-dod` skill (seed-skills/detector-dod) defines a 4-item
// Definition-of-Done for any new detector / monitor / guard / health-check /
// watchdog / keeper, but NO gate rule auto-flagged PRs touching that fleet
// infrastructure, so DoD-applicable PRs (scripts/fleet-supervisor.sh,
// scripts/*-watchdog*, scripts/*-guard*, scripts/*-keeper*) merged without the
// checklist being surfaced to the reviewer.
//
// Unlike the security path/content tags, `detector-dod` is NOT a security sink:
// it does NOT add chad. It is a DoD-APPLICABILITY flag that routes to the
// EXISTING thor (qa) seat -- always present, always owned -- making the DoD
// explicit and surfaced (see requiredSeatsForRisk). This deliberately does NOT
// introduce a brand-new required seat with no live owner (card b77c9a31's
// design-seat dead-end class). Conservative, path-based, over-match-safe: a false
// positive only reminds thor to apply a checklist thor already reviews for.
export function isDetectorPath(filename: string): boolean {
  if (typeof filename !== 'string' || filename.length === 0) return false
  const f = filename.toLowerCase()
  // Only the fleet scripts/ infra dir is auto-flagged (conservative scope).
  if (f === 'scripts/fleet-supervisor.sh') return true
  if (!f.startsWith('scripts/')) return false
  const base = f.split('/').pop() ?? f
  if (base.includes('-watchdog') || base.includes('-guard') || base.includes('-keeper')) return true
  return false
}

// detector-dod path tag. Emitted iff isDetectorPath; the single tag mirrors the
// pathTags/contentTags shape so it flows through classifyDiffRisk into risk_tags.
export function detectorPathTags(filename: string): Tag[] {
  return isDetectorPath(filename) ? ['detector-dod'] : []
}

// v2-P1 §2 Pillar-2 enforcement (card 8698b168, spec store/v2-spec-p1-detector.md).
//
// FP-bypass fixture requirement: when a PR modifies a detector/watchdog/guard/keeper
// file, the diff MUST include at least one FP-bypass test fixture demonstrating that
// the detector does NOT fire on a known benign/transient case (§3 taxonómia).
//
// If the diff has a detector path but NO test file with an FP-bypass pattern, emit
// `detector-fp-bypass-missing` (medium, routes to Thor). This is a CONTENT check on
// the detector PR diff, not a path-only flag.
//
// FP-bypass patterns: assertNotIn, assertFalse, .not.to, expect.*not, NOT_TRIGGER,
// benign, fp-bypass, false.positive, no.*warning (case-insensitive). The check
// looks at test files only (*.test.ts, *_test.py, test_*.py, *.spec.ts) to avoid
// matching incidental negations in the production code.
//
// Fail-direction: fail-silent. If no detector path is touched, the check is a no-op.
// If we can't find a test file, we emit the finding (fail-closed on the DoD side).

const FP_BYPASS_LINE_RE = /assertNotIn|assertFalse|\.not\b|expect.*(?:not|false)\b|NOT_TRIGGER|benign|fp.bypass|false.positive|no.*warning|not.*trigger|not.*emit/i

function isTestFile(filename: string): boolean {
  const f = filename.toLowerCase()
  return (
    f.includes('.test.') || f.includes('_test.') || f.includes('/test_') ||
    f.includes('__tests__') || f.includes('.spec.')
  )
}

export function detectorFpBypassTags(files: PrFileDiff[]): Tag[] {
  const hasDetectorPath = files.some(f => isDetectorPath(f.filename))
  if (!hasDetectorPath) return []

  // Look for an FP-bypass pattern in any test file added line.
  const hasFpBypassFixture = files.some(f =>
    isTestFile(f.filename) &&
    f.patchPresent &&
    f.addedLines.some(line => FP_BYPASS_LINE_RE.test(line)),
  )

  return hasFpBypassFixture ? [] : ['detector-fp-bypass-missing']
}

// Content-tag signals, matched against ADDED lines only (so removing a dangerous
// line never ADDS a tag, and unrelated context never trips one). Conservative:
// a match ADDS a tag; over-matching is safe (a harmless extra chad seat), a
// false-negative is the class we must avoid, so the set errs toward over-match.
const DESTRUCTIVE_RE: RegExp[] = [
  // `rm -rf` (flag clusters with r before f: -rf, -Rf, -rfv). ACCEPTED RESIDUAL
  // (Chad obligation c1): reversed `rm -fr` and split `rm -r -f` are NOT matched
  // -- an accepted gap under the trusted-author model; the §10 metric surfaces
  // whether the anchor needs tuning.
  /\brm\s+-[a-z]*r[a-z]*f[a-z]*\b/i,
  /\bdrop\s+table\b/i,
  /\btruncate\s+table\b/i,
  /--force\b/, // git push --force / --force-with-lease
  /\bgit\s+reset\s+.*--hard\b/i,
  /\bshutil\.rmtree\b/,
  /\brimraf\b/,
  /\bfs\.rm(Sync)?\s*\([^)]*recursive/i,
  // fs.rmdir/rmdirSync is deprecated in favour of fs.rm, but old code still uses
  // it; a recursive rmdir is the same destructive class (card cdfa008a).
  /\bfs\.rmdir(Sync)?\s*\([^)]*recursive/i,
]
const EXEC_RE: RegExp[] = [
  /\bchild_process\b/,
  /\bexecFileSync\b|\bexecSync\b/,
  /\beval\s*\(/,
  /\bnew\s+Function\s*\(/,
  /\bos\.system\s*\(/,
  // os.popen also spawns a shell; the os.system anchor alone misses it (card cdfa008a).
  /\bos\.popen\s*\(/,
  /\bsubprocess\b/,
  /\bspawnSync\b|\bspawn\s*\(/,
]
// input-parsing -- NARROWED (NoA review pt 2): unsafe deserializers OR a parse
// primitive co-located ON THE SAME added line with a request/network source
// token. Plain JSON.parse of internal/config data does NOT tag.
const UNSAFE_DESER_RE: RegExp[] = [/\bpickle\.loads?\s*\(/, /\bresolve_entities\s*=\s*true\b/i]
const PARSE_RE = /\bJSON\.parse\s*\(|\.parse\s*\(/
const REQUEST_SOURCE_RE = /\b(req|request|body|payload|webhook|socket|response)\b/

function lineHasInputParsing(line: string): boolean {
  // (a) yaml.load without a Safe loader
  if (/\byaml\.load\s*\(/.test(line) && !/safe/i.test(line)) return true
  // (a) other inherently-unsafe deserializers
  if (UNSAFE_DESER_RE.some((re) => re.test(line))) return true
  // (b) a parse primitive co-located with a request/network source token
  if (PARSE_RE.test(line) && REQUEST_SOURCE_RE.test(line)) return true
  return false
}

export function contentTags(addedLines: string[]): Tag[] {
  const tags = new Set<Tag>()
  for (const line of addedLines) {
    if (DESTRUCTIVE_RE.some((re) => re.test(line))) tags.add('destructive')
    if (EXEC_RE.some((re) => re.test(line))) tags.add('exec')
    if (lineHasInputParsing(line)) tags.add('input-parsing')
  }
  return [...tags]
}

// ---------------------------------------------------------------------------
// terminal-exec-exposure (card bb2498e5): write-PTY / remote-terminal surface.
//
// A PR that enables write-access to a web terminal is a RCE-class surface:
// the original gap (PR #1116, mobile session-viewer) was classified low because
// no path pattern matched `src/web/routes/agent-terminal.ts`, so Chad was not
// auto-required and a missing basic-auth write-mode guard went unreviewed.
//
// Two complementary detectors, both emit HIGH 'terminal-exec-exposure':
//   (a) Path-based umbrella: known terminal-serving routes + any src/web path
//       with 'ttyd' in the basename; PTY files anywhere under src/ or scripts/.
//   (b) Content-based: added lines that enable write-mode on a PTY/terminal
//       interface (writeOnly:false, node-pty spawn, xterm instantiation, ttyd).
// Either trigger is sufficient (conservative: a false positive only adds Chad).
// ---------------------------------------------------------------------------

function isTerminalExecPath(filename: string): boolean {
  if (typeof filename !== 'string' || filename.length === 0) return false
  const f = filename.toLowerCase()
  // Known terminal-serving route (the agent web-terminal, write-access surface).
  if (f === 'src/web/routes/agent-terminal.ts') return true
  const base = f.split('/').pop() ?? f
  // Any src/web file whose basename contains 'ttyd' (web terminal daemon integration).
  if (f.startsWith('src/web/') && base.includes('ttyd')) return true
  // PTY-related files under src/ or scripts/ (e.g. pty-bridge.ts, pty-manager.ts).
  if ((f.startsWith('src/') || f.startsWith('scripts/')) && base.includes('pty')) return true
  return false
}

// Content patterns for terminal/PTY write-exposure.
// writeOnly:false is the specific pattern that enabled write mode in PR #1116.
// node-pty / pty.spawn signal programmatic PTY management.
// xterm signals a web terminal emulator frontend being wired up.
// ttyd anywhere in added code = a web terminal daemon reference.
const TERMINAL_EXEC_CONTENT_RE: RegExp[] = [
  /\bttyd\b/,
  /\bnode-pty\b|\bpty\.spawn\s*\(/,
  /\bwriteOnly\s*:\s*false\b/i,
  /\bxterm\b/,
]

export function terminalExecTags(files: PrFileDiff[]): Tag[] {
  const hasTerminalPath = files.some(f => isTerminalExecPath(f.filename))
  if (hasTerminalPath) return ['terminal-exec-exposure']
  const hasTerminalContent = files.some(f =>
    f.patchPresent && f.addedLines.some(line =>
      TERMINAL_EXEC_CONTENT_RE.some(re => re.test(line))
    )
  )
  return hasTerminalContent ? ['terminal-exec-exposure'] : []
}

const HIGH_TAGS: readonly Tag[] = ['security', 'credential', 'destructive', 'terminal-exec-exposure']
// `detector-dod` (card 84b89210) is a medium DoD-applicability flag -- it marks a
// detector/watchdog PR that must satisfy the Definition-of-Done checklist, not a
// security sink. It routes to the existing thor seat (requiredSeatsForRisk), not chad.
const MEDIUM_TAGS: readonly Tag[] = ['input-parsing', 'exec', 'detector-dod', 'detector-fp-bypass-missing']

// The tag -> risk-level rule (max-wins). Extracted as the SINGLE SOURCE of the
// level derivation (card c81ce4bf): both classifyDiffRisk (diff-derived tags)
// and the card-intake triage predictor (text-predicted tags, src/web/intake-
// triage.ts) call THIS function, so the level definition lives in exactly one
// place and there is no parallel second risk concept. Pure refactor of the
// inline logic that classifyDiffRisk used before -- a verbatim-equivalence test
// (gate-check-leveltags) pins that classifyDiffRisk output is unchanged.
export function levelForTags(tags: readonly Tag[]): RiskLevel {
  if (tags.some((t) => HIGH_TAGS.includes(t))) return 'high'
  if (tags.some((t) => MEDIUM_TAGS.includes(t))) return 'medium'
  return 'low'
}

// Pure classifier: (diff) -> matrix. No clock, no network, no randomness. Same
// diff -> same matrix, always. Empty file list -> unknown (fail-closed).
export function classifyDiffRisk(files: PrFileDiff[]): DiffRisk {
  const tags = new Set<Tag>()
  let unknown = files.length === 0
  for (const f of files) {
    for (const t of pathTags(f.filename)) tags.add(t)
    for (const t of detectorPathTags(f.filename)) tags.add(t)
    if (!f.patchPresent) {
      unknown = true
    } else {
      for (const t of contentTags(f.addedLines)) tags.add(t)
    }
  }
  // v2-P1 §2 Pillar-2: FP-bypass fixture check across the whole diff (card 8698b168).
  for (const t of detectorFpBypassTags(files)) tags.add(t)
  // card bb2498e5: write-PTY / remote-terminal surface -> terminal-exec-exposure (HIGH).
  for (const t of terminalExecTags(files)) tags.add(t)
  const tagList = [...tags].sort()
  const level = levelForTags(tagList)
  return { tags: tagList, level, unknown }
}

// The derived req-matrix: floor [qa, dave]; +chad for ANY tag OR unknown
// (strict default). This is a SUPERSET of requiredReviewers for the same diff
// (chad fires whenever a path tag is present -- which is exactly when
// isSecuritySensitivePath was true -- plus the new content/unknown cases).
// Strictly additive (card 99d18f95): design seat appended when uiTouched or
// ux-review label present; never substitutes an existing reviewer.
export function requiredSeatsForRisk(
  risk: DiffRisk,
  uiTouched?: boolean,
  hasUxReviewLabel?: boolean,
): Reviewer[] {
  const qa = getQaSeat()
  // `detector-dod` (card 84b89210) and `detector-fp-bypass-missing` (card 8698b168)
  // both route to the qa (thor) seat -- ALWAYS in the floor -- so neither must trip
  // the chad trigger on its own. Both are DoD-completeness flags, not security sinks.
  // Chad fires for SECURITY-relevant tags (security/credential/destructive/
  // terminal-exec-exposure/input-parsing/exec) or unknown content.
  // `terminal-exec-exposure` (card bb2498e5) IS a security sink (HIGH) and is NOT
  // excluded here -- it always triggers chad.
  const DOD_ONLY_TAGS = new Set<string>(['detector-dod', 'detector-fp-bypass-missing'])
  const chadTags = risk.tags.filter((t) => !DOD_ONLY_TAGS.has(t))
  const base: Reviewer[] = (chadTags.length > 0 || risk.unknown) ? [qa, 'dave', 'chad'] : [qa, 'dave']
  if (uiTouched || hasUxReviewLabel) base.push('design')
  return base
}

// The standing backup seat promoted when a required reviewer recuses (card
// 46de122b). Chad is the fleet's technical/security second seat.
const RECUSAL_BACKUP: Reviewer = 'chad'

export interface RecusalResult {
  required: Reviewer[]
  recused: Reviewer[]
}

// Author recusal (card 46de122b, MG-SEC7). A PR's author cannot fill their own
// gate seat -- MG-SEC5 blocks self-approval -- so hard-requiring a reviewer who
// authored the PR deadlocks the merge (PR#417: required=[thor,dave], author=dave,
// dave-seat unfillable -> 403 forever). This recuses a reviewer-author and
// promotes the backup seat (chad), but ONLY when that preserves coverage:
//   - author must be a gate reviewer AND currently in `required` (else identity);
//   - NEVER recuse the backup itself: on a security PR chad IS the sole security
//     seat, and recusing it would let the PR pass with zero security review
//     (#206 class). Keep it required so the seat stays unfillable-by-author and
//     the gate blocks until an operator relay records a real approval;
//   - NEVER drop below 2 distinct required reviewers.
// The trusted author identity comes ONLY from the identity-bound gate_pr_authors
// record (readPrAuthor) -- never from the GitHub PR user, which is the shared bot
// for every agent. A null / non-reviewer author is the identity function, so the
// gate behaves exactly as before recusal existed (fail-safe, strictly additive).
export function applyAuthorRecusal(required: Reviewer[], author: string | null): RecusalResult {
  if (!isValidReviewer(author) || !required.includes(author)) {
    return { required, recused: [] }
  }
  // Never recuse the backup seat -- it has no further substitute, and on a
  // security PR it is the only security review. Leave it required so the gate
  // blocks until an operator relay fills it.
  if (author === RECUSAL_BACKUP) {
    return { required, recused: [] }
  }
  // author is thor or dave: drop them, ensure the backup is present. Preserve the
  // original relative order (thor, dave, chad) rather than sorting -- the set is a
  // display convention, not alphabetical.
  const next = required.filter((r) => r !== author)
  if (!next.includes(RECUSAL_BACKUP)) next.push(RECUSAL_BACKUP)
  // Defensive floor: never emit a sub-2 required set (cannot occur for the
  // thor/dave x {security,non-security} matrix, but never weaken below 2).
  if (new Set(next).size < 2) {
    return { required, recused: [] }
  }
  return { required: next, recused: [author] }
}

export interface ApprovalRow {
  reviewer: string
  verdict: string
  recorded_at: number
}

// Proxy-record warning (card bb86cfa5): detects suspiciously fast batch-recording
// on the current SHA. When all approved seats are recorded within a short window
// (default 30s), the pattern suggests a single actor batch-recorded multiple
// reviewer seats rather than independent reviewers approving at their own pace.
//
// Advisory only -- does NOT affect `pass`. Under C-BIND (card db9bc192) this will
// become a BLOCK when the per-agent token reveals recorded_by != reviewer directly.
export interface ProxyRecordWarning {
  detected: boolean
  spread_seconds: number  // recorded_at max - min across approved seats
  seat_count: number      // number of approved seats on this sha
}

// Detects the proxy-record pattern. At least 2 approved seats are required --
// a single-seat gate cannot exhibit batch-proxy behaviour by definition.
//
// Seats are counted NET-approved per DISTINCT reviewer with latest-wins, aligned
// with evaluateApprovals (card 5790f343): a reviewer whose LATEST verdict on this
// sha is a block -- including an approve-then-block rescind -- is not a passing
// seat and must not inflate seat_count, and duplicate approved rows from one
// reviewer collapse to a single seat (MG-SEC6). Rows arrive ordered recorded_at
// ASC, so the last 'approved' row per reviewer is their effective approval time.
export function detectProxyRecordPattern(
  approvals: ApprovalRow[],
  windowSeconds = 30,
): ProxyRecordWarning {
  const latestVerdict = new Map<string, string>()
  const latestApprovedAt = new Map<string, number>()
  for (const a of approvals) {
    latestVerdict.set(a.reviewer, a.verdict)
    if (a.verdict === 'approved') latestApprovedAt.set(a.reviewer, a.recorded_at)
  }
  const times: number[] = []
  for (const [reviewer, verdict] of latestVerdict) {
    if (verdict === 'approved') times.push(latestApprovedAt.get(reviewer)!)
  }
  if (times.length < 2) {
    return { detected: false, spread_seconds: 0, seat_count: times.length }
  }
  const spread = Math.max(...times) - Math.min(...times)
  return {
    detected: spread < windowSeconds,
    spread_seconds: spread,
    seat_count: times.length,
  }
}

export interface GateEvaluation {
  approved: string[] // distinct reviewers with an approved verdict and NO block
  blocked: string[] // distinct reviewers with any blocked verdict on this sha
  missing: string[] // required reviewers not present in `approved`
  pass: boolean
}

// Core gate evaluation over the approval rows for ONE (pr, head_sha) pair.
//
// Latest-wins per reviewer (card e48ad18c): readApprovals returns rows ordered
// recorded_at ASC, id ASC, so iterating and overwriting a Map gives each
// reviewer's LAST verdict as the effective one. A rescinded block (block->approve)
// clears to approved; a rescinded approval (approve->block) hardens to blocked.
//
// Distinct-reviewer (MG-SEC6): the Map keyed by reviewer naturally de-duplicates,
// so multiple rows claiming `reviewer=thor` produce exactly one effective verdict.
export function evaluateApprovals(approvals: ApprovalRow[], required: Reviewer[]): GateEvaluation {
  const latestVerdict = new Map<string, string>()
  for (const a of approvals) {
    latestVerdict.set(a.reviewer, a.verdict)
  }
  const blockedSet = new Set<string>()
  const approvedSet = new Set<string>()
  for (const [reviewer, verdict] of latestVerdict) {
    if (verdict === 'blocked') blockedSet.add(reviewer)
    else if (verdict === 'approved') approvedSet.add(reviewer)
  }
  const blocked = [...blockedSet].sort()
  const approved = [...approvedSet].sort()
  const missing = required.filter((r) => !approvedSet.has(r))
  const pass = blocked.length === 0 && missing.length === 0
  return { approved, blocked, missing, pass }
}

export interface GithubPrInfo {
  headSha: string
  files: string[]
  // Per-file added-lines + patch-presence for content-tag derivation (card
  // 66cf63ed). OPTIONAL for back-compat: a caller that supplies only `files`
  // gets the legacy path-only classification (see riskForPrInfo); the real
  // fetchPrInfo populates this so content tags and unknown->chad activate.
  fileDiffs?: PrFileDiff[]
  // PR labels for ux-review label override (card 99d18f95). Optional for
  // back-compat: absent or undefined -> no label-based design seat trigger.
  labels?: string[]
}

// Derive the risk matrix from PR info. With fileDiffs -> full classifier
// (path + content + unknown). Without -> LEGACY path-only fallback, byte-
// identical to the pre-classifier behaviour (no content inspection, never
// unknown) so existing files-only callers/fixtures are unchanged.
export function riskForPrInfo(info: GithubPrInfo): DiffRisk {
  if (info.fileDiffs !== undefined) {
    return classifyDiffRisk(info.fileDiffs)
  }
  const tags = new Set<Tag>()
  for (const f of info.files) {
    for (const t of pathTags(f)) tags.add(t)
    for (const t of detectorPathTags(f)) tags.add(t)
  }
  const tagList = [...tags].sort()
  return { tags: tagList, level: levelForTags(tagList), unknown: false }
}

// -- SHA-drift auto-notify detector (card 1d1a856e) --------------------------------
//
// Pure, IO-free: takes the seat list (from readApprovedSeatsByPr) and the live
// head SHA, returns the set of reviewers whose latest approval sits on a stale
// SHA. Called from the /api/gate/check handler after runGateCheck returns the
// live head.

export interface DriftEntry {
  reviewer: string
  old_sha: string
}

// A seat slice as returned by readApprovedSeatsByPr (gate-db.ts). Redeclared
// here so gate-check.ts stays IO-free (no import from gate-db).
export interface SeatByOldSha {
  head_sha: string
  reviewer: string
}

// Returns one DriftEntry per reviewer whose latest approved seat is on a SHA
// that is NOT equal to `liveHeadSha`, AND who does NOT have a latest approved
// seat on `liveHeadSha` itself.
//
// Latest-wins within the input list (same as evaluateApprovals): if the same
// reviewer appears on multiple SHAs the LAST appearance (by array position, as
// returned by readApprovedSeatsByPr ordered by recorded_at ASC) is the one
// that counts. If the latest SHA for a reviewer IS `liveHeadSha`, they already
// re-approved and are NOT notified.
export function computeDriftNotifications(seats: SeatByOldSha[], liveHeadSha: string): DriftEntry[] {
  // Build latest SHA per reviewer (last occurrence wins, mirroring latest-wins).
  const latestSha = new Map<string, string>()
  for (const { head_sha, reviewer } of seats) {
    latestSha.set(reviewer, head_sha)
  }
  const result: DriftEntry[] = []
  for (const [reviewer, sha] of latestSha) {
    if (sha !== liveHeadSha) {
      result.push({ reviewer, old_sha: sha })
    }
  }
  return result
}

// Pure, IO-free grinding-detect for the drift-notify path (card 7659af50).
//
// Returns true when two DISTINCT full SHAs share an N-hex leading prefix. This
// is the SHA-prefix-collision signature a grinding attacker would produce. In
// our threat model only fleet-PAT agents can push to our branches, so a true
// result is almost always a benign generator/data artifact -- but it is still
// surfaced as a SECURITY ALERT for review because an identical short prefix on
// two distinct heads is self-refuting in any truncated display.
//
// `oldSha`/`newSha` are expected to be full 40-hex SHAs; the function makes no
// IO calls and does not validate hex-ness (callers pass validated SHAs).
export function isSuspiciousShaPrefixCollision(
  oldSha: string,
  newSha: string,
  prefixLen = 8,
): boolean {
  return oldSha !== newSha && oldSha.slice(0, prefixLen) === newSha.slice(0, prefixLen)
}

export interface GateCheckDeps {
  // Fetches the LIVE head.sha and changed-file list from GitHub. Injected so the
  // pure check orchestration is testable without network access.
  fetchPr: (pr: number) => Promise<GithubPrInfo>
  readApprovals: (pr: number, sha: string) => ApprovalRow[]
  hasActiveOverride: (pr: number, sha: string) => boolean
  // Independent Buster-CI status for the CURRENT (pr, sha). Optional so existing
  // callers keep their exact behaviour: omitted -> `none`, never enforced.
  ciStatus?: (pr: number, sha: string) => CiStatus
  // Whether a CI PASS is required for the gate to pass (env GATE_CI_REQUIRED).
  // Default false -> observability only.
  ciRequired?: boolean
  // Trusted PR author from the identity-bound gate_pr_authors record (card
  // 46de122b). Optional so existing callers are unchanged: omitted -> null author
  // -> no recusal (fail-safe identity behavior).
  readAuthor?: (pr: number) => string | null
}

export interface GateCheckResult {
  pr_number: number
  head_sha: string
  required: string[]
  approved: string[]
  blocked: string[]
  missing: string[]
  pass: boolean
  override_active: boolean
  // Independent-CI surface (card 0c166e48). ci_status is always reported;
  // ci_required reflects the rollout flag; ci_pass is the derived gate input.
  ci_status: CiStatus
  ci_required: boolean
  ci_pass: boolean
  // Author-recusal surface (card 46de122b). `author` is the trusted recorded
  // author (null when unknown -> no recusal, diagnosable rather than silent);
  // `recused` lists reviewers dropped from `required` because they authored the PR.
  author: string | null
  recused: string[]
  // Derived risk surface (card 66cf63ed). Auditable record of WHY the seat-set
  // was what it was: `risk_tags` are the derived surface tags, `risk_level` the
  // max-wins level, `risk_unknown` true when content could not be classified
  // (binary/omitted patch -> chad forced). Advisory/observability -- the ENFORCED
  // input is always this check-time re-derivation over the live head.
  risk_tags: string[]
  risk_level: string
  risk_unknown: boolean
  // UX/UI design-review leg (card 99d18f95). True when any changed file matches
  // the UI-surface allowlist OR the ux-review label is present. The design seat
  // is in `required` iff ui_touched is true.
  ui_touched: boolean
  // Proxy-record warning (card bb86cfa5). Advisory -- does NOT affect pass.
  // Fires when 2+ approved seats on the current sha were recorded within a short
  // window, indicating possible batch proxy-recording rather than independent review.
  proxy_record_warning: ProxyRecordWarning
}

// MG-AC3 / MG-AC6 -- the gate check. Always evaluates against the CURRENT
// head.sha fetched from GitHub, so approvals recorded against a stale sha (the
// PR was rebased / got a new commit) are simply not found and the gate fails
// with everything missing. A Boss-level override for the current (pr, sha)
// forces pass=true (MG-AC7) while still reporting the underlying approval state.
export async function runGateCheck(pr: number, deps: GateCheckDeps): Promise<GateCheckResult> {
  const info = await deps.fetchPr(pr)
  const headSha = info.headSha
  // Derived risk matrix (card 66cf63ed), re-computed from the LIVE head every
  // check -- never read from a stored gate_pr_risk intake row (that row is
  // advisory/audit only; a stale intake could under-require). This re-derivation
  // is the SOLE enforcement input (same principle as head-sha-bound approvals).
  const risk = riskForPrInfo(info)
  const uiTouched = info.files.some(isUiSurfacePath)
  const hasUxReviewLabel = (info.labels ?? []).includes('ux-review')
  // Author recusal (card 46de122b): a reviewer who authored the PR cannot fill
  // their own seat, so drop them from `required` and promote the backup. Author
  // comes from the trusted identity-bound record; null (or no dep) -> no recusal.
  const author = deps.readAuthor ? deps.readAuthor(pr) : null
  const recusal = applyAuthorRecusal(requiredSeatsForRisk(risk, uiTouched, hasUxReviewLabel), author)
  const required = recusal.required
  const rawApprovals = deps.readApprovals(pr, headSha)
  const evaluation = evaluateApprovals(rawApprovals, required)
  const proxyWarning = detectProxyRecordPattern(rawApprovals)
  const overrideActive = deps.hasActiveOverride(pr, headSha)

  // Independent Buster-CI (card 0c166e48). ci_status is bound to the live head
  // (same-head invariant): a stale bundle for an old sha is simply not found.
  // When enforcement is on, a fresh CI PASS is required IN ADDITION to the
  // reviewer seats; CI can never substitute for a missing seat. A Boss override
  // forces pass regardless (emergency path), same as for the reviewer gate.
  const ciStatus = deps.ciStatus ? deps.ciStatus(pr, headSha) : 'none'
  const ciPass = ciStatus === 'pass'
  const ciRequired = deps.ciRequired ?? false
  const ciSatisfied = !ciRequired || ciPass

  return {
    pr_number: pr,
    head_sha: headSha,
    required,
    approved: evaluation.approved,
    blocked: evaluation.blocked,
    missing: evaluation.missing,
    pass: overrideActive ? true : evaluation.pass && ciSatisfied,
    override_active: overrideActive,
    ci_status: ciStatus,
    ci_required: ciRequired,
    ci_pass: ciPass,
    author: author ?? null,
    recused: recusal.recused,
    risk_tags: risk.tags,
    risk_level: risk.level,
    risk_unknown: risk.unknown,
    ui_touched: uiTouched || hasUxReviewLabel,
    proxy_record_warning: proxyWarning,
  }
}
