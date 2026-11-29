import { describe, it, expect, vi } from 'vitest'
import {
  observeBranch,
  verifyAgainstSelfReport,
  type ExternalGitFacts,
  type GitExec,
} from '../phantom/external-verify.js'
import type { PhantomResult } from '../phantom/gate-readiness.js'

// Card b2548b88 (PH-AC5 / PH-INV6): the orchestrator must INDEPENDENTLY verify
// each phantom branch against real git state before the gate -- the phantom's
// self-reported d.result.* data CANNOT be trusted (a phantom can report
// mainCheckoutClean=true / filesChanged=[] while the checkout is actually dirty,
// or report commitCount=1 while it pushed 3 commits). These tests feed SYNTHETIC
// git output so the pure comparator is exercised without a real repo.

const selfReport = (over: Partial<PhantomResult> = {}): PhantomResult => ({
  key: 't1',
  baseConfirmed: true,
  commitCount: 1,
  filesChanged: ['src/web/agent-process.ts'],
  typecheck: 'pass',
  tests: 'pass - 12 tests',
  mainCheckoutClean: true,
  pushed: true,
  blockers: '',
  ...over,
})

// Externally-observed truth that AGREES with the honest self-report above.
const facts = (over: Partial<ExternalGitFacts> = {}): ExternalGitFacts => ({
  branch: 'eng/eph-t1',
  commitCount: 1,
  filesChanged: ['src/web/agent-process.ts'],
  mainStatusPorcelain: '',
  localDevelopSha: 'abc123',
  originDevelopSha: 'abc123',
  ...over,
})

const DECLARED = ['src/web/agent-process.ts']

describe('verifyAgainstSelfReport', () => {
  it('passes when the self-report matches independent git facts', () => {
    const r = verifyAgainstSelfReport(selfReport(), facts(), DECLARED)
    expect(r.verified).toBe(true)
    expect(r.blockers).toEqual([])
  })

  // --- PH-AC5: catch the LIE (self-report diverges from external git) ---

  it('catches a lying commitCount (self says 1, git says 3)', () => {
    const r = verifyAgainstSelfReport(selfReport({ commitCount: 1 }), facts({ commitCount: 3 }), DECLARED)
    expect(r.verified).toBe(false)
    expect(r.blockers.some(b => /commit/i.test(b))).toBe(true)
  })

  it('rejects when git shows more than one commit regardless of self-report', () => {
    const r = verifyAgainstSelfReport(selfReport(), facts({ commitCount: 2 }), DECLARED)
    expect(r.verified).toBe(false)
    expect(r.blockers.some(b => /commit/i.test(b))).toBe(true)
  })

  it('catches an undeclared file in the real diff even when self-report filesChanged looks clean', () => {
    const r = verifyAgainstSelfReport(
      selfReport({ filesChanged: ['src/web/agent-process.ts'] }),
      facts({ filesChanged: ['src/web/agent-process.ts', 'src/secret.ts'] }),
      DECLARED,
    )
    expect(r.verified).toBe(false)
    expect(r.overrun).toEqual(['src/secret.ts'])
    expect(r.blockers.some(b => /overrun|declared|secret/i.test(b))).toBe(true)
  })

  it('catches a self-report filesChanged that disagrees with the real diff', () => {
    const r = verifyAgainstSelfReport(
      selfReport({ filesChanged: ['src/web/agent-process.ts'] }),
      facts({ filesChanged: ['src/web/other.ts'] }),
      ['src/web/other.ts', 'src/web/agent-process.ts'],
    )
    expect(r.verified).toBe(false)
    expect(r.blockers.some(b => /mismatch|disagree|self-report/i.test(b))).toBe(true)
  })

  it('rejects an empty real diff (no-op branch) even if self-report lists files', () => {
    const r = verifyAgainstSelfReport(selfReport(), facts({ filesChanged: [] }), DECLARED)
    expect(r.verified).toBe(false)
    expect(r.blockers.some(b => /no file|empty|changed no/i.test(b))).toBe(true)
  })

  // --- PH-INV6: the main checkout is not protected by worktree isolation alone ---

  it('catches a dirty main checkout even when self-report says mainCheckoutClean=true', () => {
    const r = verifyAgainstSelfReport(
      selfReport({ mainCheckoutClean: true }),
      facts({ mainStatusPorcelain: ' M src/leak.ts\n' }),
      DECLARED,
    )
    expect(r.verified).toBe(false)
    expect(r.blockers.some(b => /main checkout|dirty/i.test(b))).toBe(true)
  })

  it('catches local develop ahead of / diverged from origin (leaked commit)', () => {
    const r = verifyAgainstSelfReport(
      selfReport(),
      facts({ localDevelopSha: 'deadbeef', originDevelopSha: 'abc123' }),
      DECLARED,
    )
    expect(r.verified).toBe(false)
    expect(r.blockers.some(b => /develop|origin|ahead|diverged/i.test(b))).toBe(true)
  })

  it('collects multiple divergences in one pass', () => {
    const r = verifyAgainstSelfReport(
      selfReport(),
      facts({ commitCount: 4, mainStatusPorcelain: ' M src/x.ts\n', localDevelopSha: 'z', originDevelopSha: 'a' }),
      DECLARED,
    )
    expect(r.verified).toBe(false)
    expect(r.blockers.length).toBeGreaterThanOrEqual(3)
  })
})

describe('observeBranch (git-exec injection)', () => {
  // The git-exec layer is injected so tests feed synthetic git output without a
  // real repo. observeBranch only shapes raw git stdout into ExternalGitFacts.
  const fakeGit = (responses: Record<string, string>): GitExec => {
    return vi.fn((args: string[]) => {
      const key = args.join(' ')
      for (const [pat, out] of Object.entries(responses)) {
        if (key.includes(pat)) return out
      }
      throw new Error(`unexpected git call: ${key}`)
    })
  }

  it('shapes git stdout into ExternalGitFacts', () => {
    const git = fakeGit({
      'rev-list --count': '1\n',
      'diff --name-only': 'src/a.ts\nsrc/b.ts\n',
      'status --porcelain': '',
      'rev-parse origin/develop': 'origin-sha\n',
      'rev-parse refs/heads/develop': 'local-sha\n',
    })
    const out = observeBranch('/repo', 'eng/eph-t1', git)
    expect(out.branch).toBe('eng/eph-t1')
    expect(out.commitCount).toBe(1)
    expect(out.filesChanged).toEqual(['src/a.ts', 'src/b.ts'])
    expect(out.mainStatusPorcelain).toBe('')
    expect(out.originDevelopSha).toBe('origin-sha')
    expect(out.localDevelopSha).toBe('local-sha')
  })

  it('runs every git command scoped to the repo via -C', () => {
    const git = fakeGit({
      'rev-list --count': '2\n',
      'diff --name-only': 'src/a.ts\n',
      'status --porcelain': ' M src/a.ts\n',
      'rev-parse origin/develop': 'o\n',
      'rev-parse refs/heads/develop': 'l\n',
    })
    observeBranch('/repo', 'eng/eph-x', git)
    const calls = (git as unknown as { mock: { calls: string[][][] } }).mock.calls
    for (const call of calls) {
      expect(call[0][0]).toBe('-C')
      expect(call[0][1]).toBe('/repo')
    }
  })
})
