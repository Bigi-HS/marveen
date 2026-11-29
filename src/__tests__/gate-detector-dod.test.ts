// Card 84b89210 -- auto-flag detector/watchdog/guard/keeper PRs with a
// `detector-dod` risk tag so the Definition-of-Done checklist is enforced at the
// gate.
//
// The detector-dod skill exists but no PATH-based gate rule flagged PRs touching
// fleet detector/watchdog/guard/keeper infrastructure. PRs touching
// scripts/fleet-supervisor.sh, scripts/*-watchdog*, scripts/*-guard*,
// scripts/*-keeper* merged without the DoD checklist being surfaced.
//
// HARD CONSTRAINT (card b77c9a31): do NOT create a new unowned required seat.
// The detector-dod tag routes to the EXISTING thor (qa) seat -- always present,
// always owned -- not a brand-new seat. The tag MUST appear in the gate output so
// the reviewer knows to apply the 4-item DoD checklist. It does NOT add chad (it
// is a DoD-applicability flag, not a security sink).

import { describe, it, expect } from 'vitest'
import {
  isDetectorPath,
  detectorPathTags,
  classifyDiffRisk,
  requiredSeatsForRisk,
  getQaSeat,
  runGateCheck,
  type PrFileDiff,
  type GateCheckDeps,
} from '../web/gate-check.js'

const QA = getQaSeat()
const SHA_A = 'a'.repeat(40)

function fd(filename: string, addedLines: string[] = [], patchPresent = true): PrFileDiff {
  return { filename, addedLines, patchPresent }
}

describe('isDetectorPath -- detector/watchdog/guard/keeper infra paths', () => {
  it('matches scripts/fleet-supervisor.sh', () => {
    expect(isDetectorPath('scripts/fleet-supervisor.sh')).toBe(true)
  })
  it('matches scripts/*-watchdog* (any watchdog script)', () => {
    expect(isDetectorPath('scripts/foo-watchdog.py')).toBe(true)
    expect(isDetectorPath('scripts/bigben-watchdog.sh')).toBe(true)
    expect(isDetectorPath('scripts/context-window-watchdog.ts')).toBe(true)
  })
  it('matches scripts/*-guard*', () => {
    expect(isDetectorPath('scripts/meta-supervisor-guard.sh')).toBe(true)
    expect(isDetectorPath('scripts/some-guard.py')).toBe(true)
  })
  it('matches scripts/*-keeper*', () => {
    expect(isDetectorPath('scripts/bar-keeper.sh')).toBe(true)
    expect(isDetectorPath('scripts/meta-supervisor-keeper.sh')).toBe(true)
  })
  it('does NOT match ordinary files', () => {
    expect(isDetectorPath('src/web/routes/kanban.ts')).toBe(false)
    expect(isDetectorPath('scripts/deploy.sh')).toBe(false)
    expect(isDetectorPath('README.md')).toBe(false)
    expect(isDetectorPath('')).toBe(false)
  })
  it('does NOT match a guard/watchdog substring outside scripts/', () => {
    // conservative: only the fleet scripts/ infra dir is auto-flagged
    expect(isDetectorPath('src/web/guard-helper.ts')).toBe(false)
    expect(isDetectorPath('docs/watchdog-notes.md')).toBe(false)
  })
})

describe('detectorPathTags -- emits the detector-dod tag', () => {
  it('tags detector infra paths with detector-dod', () => {
    expect(detectorPathTags('scripts/fleet-supervisor.sh')).toEqual(['detector-dod'])
    expect(detectorPathTags('scripts/foo-watchdog.py')).toEqual(['detector-dod'])
  })
  it('no tag for ordinary files', () => {
    expect(detectorPathTags('src/web/routes/kanban.ts')).toEqual([])
  })
})

describe('classifyDiffRisk -- detector-dod surfaces in risk_tags', () => {
  it('scripts/fleet-supervisor.sh gets detector-dod', () => {
    const r = classifyDiffRisk([fd('scripts/fleet-supervisor.sh', ['echo hi'])])
    expect(r.tags).toContain('detector-dod')
  })
  it('scripts/bar-keeper.sh gets detector-dod', () => {
    const r = classifyDiffRisk([fd('scripts/bar-keeper.sh', ['sleep 1'])])
    expect(r.tags).toContain('detector-dod')
  })
  it('a normal PR (kanban route) does NOT get detector-dod', () => {
    const r = classifyDiffRisk([fd('src/web/routes/kanban.ts', ['const x = 1'])])
    expect(r.tags).not.toContain('detector-dod')
  })
})

describe('requiredSeatsForRisk -- detector-dod routes to thor, NOT a new seat', () => {
  it('detector-dod alone requires thor (qa seat), does NOT add chad', () => {
    const r = classifyDiffRisk([fd('scripts/fleet-supervisor.sh', ['echo hi'])])
    const seats = requiredSeatsForRisk(r)
    expect(seats).toContain(QA) // thor (qa seat) required
    expect(seats).not.toContain('chad') // detector-dod is not a security sink
  })
  it('detector-dod does NOT introduce any new unowned seat (b77c9a31 guard)', () => {
    const r = classifyDiffRisk([fd('scripts/foo-watchdog.py', ['sleep 1'])])
    const seats = requiredSeatsForRisk(r)
    // only ever thor + dave for a pure detector path (no security/content tag)
    expect([...seats].sort()).toEqual([QA, 'dave'].sort())
  })
  it('detector-dod co-present with a security tag still requires chad (additive)', () => {
    // a watchdog script that ALSO has a destructive line -> both tags
    const r = classifyDiffRisk([fd('scripts/foo-watchdog.py', ['rm -rf "$DIR"'])])
    expect(r.tags).toContain('detector-dod')
    expect(r.tags).toContain('destructive')
    const seats = requiredSeatsForRisk(r)
    expect(seats).toContain('chad') // destructive still forces chad
    expect(seats).toContain(QA)
  })
})

describe('runGateCheck -- detector-dod surfaces on the gate result over the live head', () => {
  it('fleet-supervisor.sh PR surfaces detector-dod in risk_tags + thor required', async () => {
    const deps: GateCheckDeps = {
      fetchPr: async () => ({
        headSha: SHA_A,
        files: ['scripts/fleet-supervisor.sh'],
        fileDiffs: [fd('scripts/fleet-supervisor.sh', ['echo hi'])],
      }),
      readApprovals: () => [],
      hasActiveOverride: () => false,
    }
    const result = await runGateCheck(84, deps)
    expect(result.risk_tags).toContain('detector-dod')
    expect(result.required).toContain(QA)
    expect(result.required).not.toContain('chad')
    expect(result.pass).toBe(false) // thor seat missing
  })

  it('a normal kanban-route PR does NOT surface detector-dod', async () => {
    const deps: GateCheckDeps = {
      fetchPr: async () => ({
        headSha: SHA_A,
        files: ['src/web/routes/kanban.ts'],
        fileDiffs: [fd('src/web/routes/kanban.ts', ['const x = 1'])],
      }),
      readApprovals: () => [],
      hasActiveOverride: () => false,
    }
    const result = await runGateCheck(85, deps)
    expect(result.risk_tags).not.toContain('detector-dod')
  })
})
