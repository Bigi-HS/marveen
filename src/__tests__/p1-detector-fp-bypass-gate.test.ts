/**
 * Card 8698b168 -- v2-P1 detector FP-bypass gate enforcement.
 *
 * Spec store/v2-spec-p1-detector.md §2 Pillar-2: every detector/watchdog/guard/keeper
 * PR MUST include at least one FP-bypass test fixture. If missing, the gate emits
 * `detector-fp-bypass-missing` (medium, routes to Thor via existing DoD seat).
 *
 * Adversarial fixtures:
 *  A1 (falszifikáló): detector PR with NO FP-bypass test -> finding emitted
 *  A2 (positive): detector PR WITH FP-bypass test -> PASS, no finding
 *  A3: non-detector PR (no watchdog/guard/keeper path) -> no finding
 *  A4: fail-direction -- if the only test file has no FP-bypass pattern -> still flagged
 *  A5: FP-bypass pattern in PRODUCTION file (not a test) -> does not count, flagged
 */

import { describe, it, expect } from 'vitest'
import {
  classifyDiffRisk,
  detectorFpBypassTags,
  isDetectorPath,
  type PrFileDiff,
} from '../web/gate-check.js'

function fd(filename: string, addedLines: string[] = [], patchPresent = true): PrFileDiff {
  return { filename, addedLines, patchPresent }
}

// ---------------------------------------------------------------------------
// A1 — falszifikáló: detector PR without FP-bypass test -> finding EMITTED
// ---------------------------------------------------------------------------
describe('A1 — detector PR without FP-bypass fixture is flagged', () => {
  it('scripts/*-watchdog.py with no test file -> detector-fp-bypass-missing', () => {
    const files = [fd('scripts/foo-watchdog.py', ['def check_alive(): ...'])]
    expect(detectorFpBypassTags(files)).toContain('detector-fp-bypass-missing')
  })

  it('scripts/*-guard.sh with positive-only test (no assertNotIn) -> still flagged', () => {
    const files = [
      fd('scripts/meta-guard.sh', ['check_pid']),
      fd('scripts/__tests__/meta-guard.test.sh', ['assert_true check_pid running']),
    ]
    expect(detectorFpBypassTags(files)).toContain('detector-fp-bypass-missing')
  })

  it('classifyDiffRisk propagates the tag', () => {
    const files = [fd('scripts/keepalive-keeper.sh', ['check'])]
    const risk = classifyDiffRisk(files)
    expect(risk.tags).toContain('detector-fp-bypass-missing')
    expect(risk.level).toBe('medium')
  })
})

// ---------------------------------------------------------------------------
// A2 — positive: detector PR WITH FP-bypass fixture -> PASS
// ---------------------------------------------------------------------------
describe('A2 — detector PR with FP-bypass fixture passes', () => {
  it('assertNotIn in test file -> no finding', () => {
    const files = [
      fd('scripts/foo-watchdog.py', ['def check_alive(): ...']),
      fd('scripts/__tests__/foo-watchdog.test.py', ['assertNotIn("WARNING", output)']),
    ]
    expect(detectorFpBypassTags(files)).not.toContain('detector-fp-bypass-missing')
  })

  it('.not.toBe in vitest test file -> no finding', () => {
    const files = [
      fd('scripts/meta-guard.sh', ['check']),
      fd('src/__tests__/meta-guard.test.ts', ["expect(result).not.toBe('DOWN')"]),
    ]
    expect(detectorFpBypassTags(files)).not.toContain('detector-fp-bypass-missing')
  })

  it('benign keyword in test file -> no finding', () => {
    const files = [
      fd('scripts/fleet-supervisor.sh', ['restart_agent']),
      fd('src/__tests__/supervisor.test.ts', ['// benign: busy agent should not trigger DOWN']),
    ]
    expect(detectorFpBypassTags(files)).not.toContain('detector-fp-bypass-missing')
  })

  it('classifyDiffRisk does NOT emit finding when FP-bypass present', () => {
    const files = [
      fd('scripts/bar-keeper.py', ['check']),
      fd('src/__tests__/bar-keeper.test.ts', ['expect(isFalse(result)).toBe(true)']),
    ]
    const risk = classifyDiffRisk(files)
    expect(risk.tags).not.toContain('detector-fp-bypass-missing')
  })
})

// ---------------------------------------------------------------------------
// A3 — non-detector file: no finding
// ---------------------------------------------------------------------------
describe('A3 — non-detector PR has no FP-bypass requirement', () => {
  it('src/web/gate-check.ts change -> no detector-fp-bypass-missing', () => {
    const files = [fd('src/web/gate-check.ts', ['const x = 1'])]
    expect(detectorFpBypassTags(files)).not.toContain('detector-fp-bypass-missing')
  })

  it('scripts/deploy.sh (not watchdog/guard/keeper) -> no finding', () => {
    const files = [fd('scripts/deploy.sh', ['git pull'])]
    expect(detectorFpBypassTags(files)).not.toContain('detector-fp-bypass-missing')
  })
})

// ---------------------------------------------------------------------------
// A4 — fail-direction: test file exists but has NO FP-bypass pattern -> still flagged
// ---------------------------------------------------------------------------
describe('A4 — test file without FP-bypass pattern still triggers finding', () => {
  it('test file with only positive assertions -> flagged', () => {
    const files = [
      fd('scripts/node-watchdog.sh', ['check_alive']),
      fd('src/__tests__/node-watchdog.test.ts', [
        "it('fires on DOWN', () => {",
        "  expect(result).toBe('DOWN')",
        '})',
      ]),
    ]
    expect(detectorFpBypassTags(files)).toContain('detector-fp-bypass-missing')
  })
})

// ---------------------------------------------------------------------------
// A5 — FP-bypass pattern in production code (not test file) does NOT count
// ---------------------------------------------------------------------------
describe('A5 — FP-bypass pattern in production code does not satisfy requirement', () => {
  it('assertNotIn in the detector script itself does not count', () => {
    const files = [
      fd('scripts/foo-watchdog.py', [
        '# assertNotIn the busy state',
        'def check(): pass',
      ]),
    ]
    // The detector file is not a test file; FP-bypass must be in a test
    expect(detectorFpBypassTags(files)).toContain('detector-fp-bypass-missing')
  })
})

// ---------------------------------------------------------------------------
// isDetectorPath scope (pre-existing, regression guard)
// ---------------------------------------------------------------------------
describe('isDetectorPath scope unchanged', () => {
  it('still matches fleet-supervisor.sh', () => {
    expect(isDetectorPath('scripts/fleet-supervisor.sh')).toBe(true)
  })
  it('still rejects ordinary scripts', () => {
    expect(isDetectorPath('scripts/deploy.sh')).toBe(false)
  })
  it('still rejects src/ paths', () => {
    expect(isDetectorPath('src/web/guard-helper.ts')).toBe(false)
  })
})
