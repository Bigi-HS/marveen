import { describe, it, expect, vi } from 'vitest'
import {
  findOpenPrCollisions,
  observeOpenPrFiles,
  type OpenPrFiles,
  type GitExec,
} from '../phantom/external-verify.js'
import type { ManifestTask } from '../phantom/manifest-guard.js'

// Card adca42e4 (PH-AC3): the collision-map that unions each batch item's
// files_touched must ALSO union the files touched by currently-OPEN PRs
// (git diff --name-only origin/develop..origin/<open-PR-branch>). Any file
// touched by both a batch item and an open PR is a collision node -> the item
// must be merged-into-one / serialised, not run blind against a landing PR.

const task = (id: string, files: string[]): ManifestTask => ({ id, files_touched: files })

describe('findOpenPrCollisions', () => {
  it('returns no collisions when batch globs are disjoint from open-PR files', () => {
    const tasks = [task('a', ['src/a.ts']), task('b', ['src/b.ts'])]
    const openPr: OpenPrFiles[] = [{ branch: 'feat/x', files: ['src/x.ts'] }]
    expect(findOpenPrCollisions(tasks, openPr)).toEqual([])
  })

  it('flags a batch item whose concrete file is touched by an open PR', () => {
    const tasks = [task('a', ['src/web/App.tsx']), task('b', ['src/b.ts'])]
    const openPr: OpenPrFiles[] = [{ branch: 'feat/nav', files: ['src/web/App.tsx'] }]
    const cols = findOpenPrCollisions(tasks, openPr)
    expect(cols).toEqual([{ task: 'a', branch: 'feat/nav', file: 'src/web/App.tsx' }])
  })

  it('flags a glob batch item that matches a file in an open PR', () => {
    const tasks = [task('a', ['src/web/*.ts'])]
    const openPr: OpenPrFiles[] = [{ branch: 'feat/api', files: ['src/web/api-app.ts'] }]
    const cols = findOpenPrCollisions(tasks, openPr)
    expect(cols).toEqual([{ task: 'a', branch: 'feat/api', file: 'src/web/api-app.ts' }])
  })

  it('reports every (task, open-PR-file) collision pair', () => {
    const tasks = [task('a', ['src/shared.ts']), task('b', ['src/shared.ts'])]
    const openPr: OpenPrFiles[] = [{ branch: 'feat/z', files: ['src/shared.ts'] }]
    const cols = findOpenPrCollisions(tasks, openPr)
    expect(cols).toHaveLength(2)
    expect(cols.map(c => c.task).sort()).toEqual(['a', 'b'])
  })

  it('ignores a PR branch that is itself one of the batch tasks branches (self)', () => {
    // An open PR whose branch is eng/eph-<id> for a task IN this batch is the
    // task's own in-flight branch, not a foreign collision.
    const tasks = [task('a', ['src/a.ts'])]
    const openPr: OpenPrFiles[] = [{ branch: 'eng/eph-a', files: ['src/a.ts'] }]
    expect(findOpenPrCollisions(tasks, openPr)).toEqual([])
  })
})

describe('observeOpenPrFiles (git-exec injection)', () => {
  const fakeGit = (responses: Record<string, string>): GitExec =>
    vi.fn((args: string[]) => {
      const key = args.join(' ')
      for (const [pat, out] of Object.entries(responses)) {
        if (key.includes(pat)) return out
      }
      throw new Error(`unexpected git call: ${key}`)
    })

  it('maps each open-PR branch to its diff --name-only file list', () => {
    const git = fakeGit({
      'origin/develop..origin/feat/x': 'src/x.ts\nsrc/y.ts\n',
    })
    const out = observeOpenPrFiles('/repo', ['feat/x'], git)
    expect(out).toEqual([{ branch: 'feat/x', files: ['src/x.ts', 'src/y.ts'] }])
  })

  it('scopes each git call to the repo via -C', () => {
    const git = fakeGit({ 'origin/develop..origin/feat/x': 'src/x.ts\n' })
    observeOpenPrFiles('/repo', ['feat/x'], git)
    const calls = (git as unknown as { mock: { calls: string[][][] } }).mock.calls
    expect(calls[0][0][0]).toBe('-C')
    expect(calls[0][0][1]).toBe('/repo')
  })
})
