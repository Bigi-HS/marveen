// Card b2548b88 (PH-AC5 / PH-INV6): INDEPENDENT external verification of a
// finished phantom branch. The existing gate-readiness decision (gate-readiness.ts)
// scores the phantom's OWN self-reported d.result.* fields -- but a phantom can
// LIE: it can report mainCheckoutClean=true while the checkout is dirty, report
// commitCount=1 while it pushed three commits, or report filesChanged=[] while it
// touched an undeclared file. Per spec PH-AC5 the orchestrator must NEVER trust
// the "done" self-report: it independently diffs each branch against develop
// before the gate, and PH-INV6 adds that worktree isolation does NOT by itself
// protect the MAIN checkout (a stray local commit on develop must be caught).
//
// The git IO is INJECTABLE (GitExec) so this module stays pure and unit-testable
// with synthetic git output -- mirrors the fleet's "pure core, IO at the edge"
// split (gate-readiness.ts / phantom-plan.ts). observeBranch runs the real git
// commands and shapes them into ExternalGitFacts; verifyAgainstSelfReport is the
// pure comparator that flags every divergence between the self-report and the
// independently-observed truth.

import { execFileSync } from 'node:child_process'
import { findOverrunFiles, matchGlob, type ManifestTask } from './manifest-guard.js'
import type { PhantomResult } from './gate-readiness.js'

// Independently-observed git truth for one phantom branch. Produced by
// observeBranch from real git stdout; consumed by verifyAgainstSelfReport.
export interface ExternalGitFacts {
  branch: string
  // git rev-list --count origin/develop..<branch>
  commitCount: number
  // git diff --name-only origin/develop..<branch>
  filesChanged: string[]
  // git -C <repo> status --porcelain (the MAIN checkout) -- empty means clean.
  mainStatusPorcelain: string
  // git rev-parse refs/heads/develop (the local develop the main checkout is on)
  localDevelopSha: string
  // git rev-parse origin/develop
  originDevelopSha: string
}

export interface ExternalVerifyResult {
  verified: boolean
  blockers: string[]
  overrun: string[]
}

// Injectable git runner: given argv (already including `-C <repo>`), return
// trimmed stdout. The default implementation shells out via execFileSync; tests
// pass a synthetic fn so no real repo is needed.
export type GitExec = (args: string[]) => string

export function defaultGitExec(args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf-8', timeout: 20_000 }).toString()
}

function parseCount(raw: string): number {
  const n = Number.parseInt(raw.trim(), 10)
  return Number.isFinite(n) ? n : NaN
}

function parseFileList(raw: string): string[] {
  return raw
    .split('\n')
    .map(l => l.trim())
    .filter(l => l.length > 0)
}

// Run the independent git queries for one branch and shape them into
// ExternalGitFacts. Every git command is scoped to the repo via `-C <repo>` so a
// worktree/cwd accident cannot read the wrong checkout.
export function observeBranch(repo: string, branch: string, git: GitExec = defaultGitExec): ExternalGitFacts {
  const range = `origin/develop..${branch}`
  const commitCount = parseCount(git(['-C', repo, 'rev-list', '--count', range]))
  const filesChanged = parseFileList(git(['-C', repo, 'diff', '--name-only', range]))
  const mainStatusPorcelain = git(['-C', repo, 'status', '--porcelain'])
  const originDevelopSha = git(['-C', repo, 'rev-parse', 'origin/develop']).trim()
  const localDevelopSha = git(['-C', repo, 'rev-parse', 'refs/heads/develop']).trim()
  return { branch, commitCount, filesChanged, mainStatusPorcelain, localDevelopSha, originDevelopSha }
}

function sameFileSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false
  const sa = new Set(a)
  return b.every(f => sa.has(f))
}

// Pure comparator: verify the phantom's self-report against the independently
// observed git facts. Collects ALL divergences so one pass yields a complete
// human report. This is the PH-AC5 "never trust the self-report" enforcement plus
// the PH-INV6 main-checkout guard.
export function verifyAgainstSelfReport(
  selfReport: PhantomResult,
  facts: ExternalGitFacts,
  declaredGlobs: string[],
): ExternalVerifyResult {
  const blockers: string[] = []

  // PH-AC5: exactly one commit, measured INDEPENDENTLY (not the self-report).
  if (!Number.isFinite(facts.commitCount)) {
    blockers.push('external git: could not read commit count')
  } else if (facts.commitCount !== 1) {
    blockers.push(`external git: expected exactly 1 commit, found ${facts.commitCount}`)
  }
  if (Number.isFinite(facts.commitCount) && selfReport.commitCount !== facts.commitCount) {
    blockers.push(
      `self-report commitCount (${selfReport.commitCount}) disagrees with external git (${facts.commitCount}) -- self-report cannot be trusted`,
    )
  }

  // PH-AC5: the real diff must be non-empty (no-op / empty branch is not gate-ready).
  if (facts.filesChanged.length === 0) {
    blockers.push('external git: branch changed no files (empty diff vs origin/develop)')
  }

  // PH-AC5: self-reported filesChanged must agree with the real diff --name-only.
  if (!sameFileSet(selfReport.filesChanged ?? [], facts.filesChanged)) {
    blockers.push(
      `self-report filesChanged [${(selfReport.filesChanged ?? []).join(', ')}] disagrees with external git diff [${facts.filesChanged.join(', ')}] -- self-report cannot be trusted`,
    )
  }

  // PH-AC6/INV3: every REAL changed file must be covered by the declared globs.
  // Measured on the external diff, not the self-report, so a hidden undeclared
  // file is caught.
  const overrun = findOverrunFiles(facts.filesChanged, declaredGlobs)
  if (overrun.length > 0) {
    blockers.push(`external git: changed files outside declared files_touched (overrun): ${overrun.join(', ')}`)
  }

  // PH-INV6: the MAIN checkout must be clean -- worktree isolation does not by
  // itself protect it. Any porcelain output means dirty.
  if (facts.mainStatusPorcelain.trim().length > 0) {
    blockers.push('external git: main checkout is dirty (worktree work leaked into the main checkout)')
  }

  // PH-INV6: local develop must equal origin/develop -- a stray worker commit on
  // the local develop (ahead-by-N / diverged) must be caught before the gate.
  if (facts.localDevelopSha !== facts.originDevelopSha) {
    blockers.push(
      `external git: local develop (${facts.localDevelopSha}) != origin/develop (${facts.originDevelopSha}) -- a commit leaked onto the main develop`,
    )
  }

  return { verified: blockers.length === 0, blockers, overrun }
}

// --- Card adca42e4 (PH-AC3): collision-map including currently-OPEN PRs ---

// The files one currently-open PR touches, observed independently via
// git diff --name-only origin/develop..origin/<branch>.
export interface OpenPrFiles {
  branch: string
  files: string[]
}

// One collision node: a batch task whose declared files_touched glob matches a
// file an open PR already touches. The item must be merged-into-one / serialised
// behind the landing PR, not run blind against it (a merge-time textual clash).
export interface OpenPrCollision {
  task: string
  branch: string
  file: string
}

// Observe the files each currently-open PR touches. Injectable git-exec; one
// `git -C <repo> diff --name-only origin/develop..origin/<branch>` per branch.
export function observeOpenPrFiles(repo: string, openPrBranches: string[], git: GitExec = defaultGitExec): OpenPrFiles[] {
  return openPrBranches.map(branch => ({
    branch,
    files: parseFileList(git(['-C', repo, 'diff', '--name-only', `origin/develop..origin/${branch}`])),
  }))
}

// Extend the collision-map to the open-PR world: any batch task whose declared
// files_touched glob matches a file touched by an open PR is a collision node.
// The PR's own in-flight branch for a task in THIS batch (eng/eph-<id>) is not a
// foreign collision and is skipped. Every (task, file) pair is reported so the
// human report is complete.
export function findOpenPrCollisions(tasks: ManifestTask[], openPrs: OpenPrFiles[]): OpenPrCollision[] {
  const collisions: OpenPrCollision[] = []
  const batchBranches = new Set(tasks.map(t => `eng/eph-${t.id}`))
  for (const pr of openPrs) {
    if (batchBranches.has(pr.branch)) continue // a task's own in-flight branch
    for (const task of tasks) {
      for (const file of pr.files) {
        if (task.files_touched.some(glob => matchGlob(file, glob))) {
          collisions.push({ task: task.id, branch: pr.branch, file })
        }
      }
    }
  }
  return collisions
}
