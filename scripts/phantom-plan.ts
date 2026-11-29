#!/usr/bin/env -S npx tsx
// Card 9118c069: thin tsx entrypoint for the phantom-runner planner.
//
// Reads a phantom-task-manifest directory (one JSON task per file, per the
// phantom-task-manifest skill / card 52ec0377) and prints the ExecutionPlan as
// JSON on stdout. The plan is then fed to the sandboxed Workflow executor:
//
//   npx tsx scripts/phantom-plan.ts <manifest-dir> [model] > /tmp/plan.json
//   # then run the phantom-executor workflow with args = the parsed plan JSON
//
// All planning (parse/validate/conflict/wave) lives in src/phantom/runner.ts so
// it is unit-tested; this file is only the file IO + CLI glue (not in the tsc
// include set, run via tsx).
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { planManifest, DEFAULT_PHANTOM_MODEL } from '../src/phantom/runner.js'
import { observeOpenPrFiles } from '../src/phantom/external-verify.js'

function readManifestDir(dir: string): unknown[] {
  const files = readdirSync(dir).filter(f => f.endsWith('.json')).sort()
  if (files.length === 0) {
    throw new Error(`no .json manifest task files in ${dir}`)
  }
  return files.map(f => {
    const path = join(dir, f)
    try {
      return JSON.parse(readFileSync(path, 'utf-8'))
    } catch (err) {
      throw new Error(`invalid JSON in ${path}: ${err instanceof Error ? err.message : String(err)}`)
    }
  })
}

function main(argv: string[]): number {
  const dir = argv[2]
  if (!dir) {
    process.stderr.write('usage: phantom-plan.ts <manifest-dir> [model]\n')
    return 2
  }
  const model = argv[3] ?? DEFAULT_PHANTOM_MODEL
  const repo = process.env.MARVEEN_ROOT ?? '/home/domin/marveen'

  let rawTasks: unknown[]
  try {
    rawTasks = readManifestDir(dir)
  } catch (err) {
    process.stderr.write(`phantom-plan: ${err instanceof Error ? err.message : String(err)}\n`)
    return 2
  }

  // Card adca42e4 (PH-AC3): extend the collision-map to currently-open PRs.
  // The caller passes the open-PR branch names (comma-separated) via
  // PHANTOM_OPEN_PR_BRANCHES; we observe each branch's files independently
  // (git diff --name-only origin/develop..origin/<branch>). Any batch item that
  // overlaps an open PR is surfaced in plan.openPrCollisions. A git failure here
  // must NOT silently drop the guard -- fail the plan loudly.
  const openPrEnv = (process.env.PHANTOM_OPEN_PR_BRANCHES ?? '').trim()
  const openPrBranches = openPrEnv ? openPrEnv.split(',').map(s => s.trim()).filter(Boolean) : []
  let openPrFiles
  try {
    openPrFiles = openPrBranches.length > 0 ? observeOpenPrFiles(repo, openPrBranches) : []
  } catch (err) {
    process.stderr.write(`phantom-plan: failed to observe open-PR files: ${err instanceof Error ? err.message : String(err)}\n`)
    return 2
  }

  const plan = planManifest(rawTasks, { repo, model, openPrFiles })
  if (!plan.ok) {
    process.stderr.write('phantom-plan: manifest invalid:\n  ' + plan.errors.join('\n  ') + '\n')
    return 1
  }

  if (plan.openPrCollisions.length > 0) {
    process.stderr.write(
      'phantom-plan: WARNING -- PH-AC3 open-PR collision(s) detected (re-plan: merge-into-one or serialise behind the landing PR):\n' +
        plan.openPrCollisions.map(c => `  task ${c.task} overlaps open PR ${c.branch} on ${c.file}`).join('\n') +
        '\n',
    )
  }

  process.stdout.write(JSON.stringify(plan, null, 2) + '\n')
  return 0
}

process.exit(main(process.argv))
