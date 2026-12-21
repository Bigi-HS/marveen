/**
 * Card bb2498e5 -- terminal-exec-exposure gate tag adversarial fixtures.
 *
 * Root cause: PR #1116 (mobile session-viewer write-mode) classified as low risk;
 * Chad not auto-required; a missing basic-auth guard on write-mode went unreviewed.
 *
 * Fix: `terminal-exec-exposure` (HIGH) triggers for:
 *   (a) Path-based: src/web/routes/agent-terminal.ts, src/web/[ttyd], src/[pty] paths
 *   (b) Content-based: writeOnly:false, node-pty, pty.spawn, xterm, ttyd
 *
 * Adversarial fixtures:
 *   A1 (falszifikáló): agent-terminal.ts path -> HIGH, chad required
 *   A2 (falszifikáló): writeOnly:false content -> HIGH, chad required
 *   A3 (positive): non-terminal path, no matching content -> no tag
 *   A4 (fail-direction): writeOnly:true (read-only mode) -> NOT tagged
 *   A5 (content): node-pty reference in added lines -> tagged
 *   A6 (content): xterm instantiation -> tagged
 *   A7 (path): pty-bridge.ts under src/ -> tagged
 *   A8 (seat): terminal-exec-exposure tag requires chad in requiredSeatsForRisk
 */

import { describe, it, expect } from 'vitest'
import {
  terminalExecTags,
  classifyDiffRisk,
  requiredSeatsForRisk,
  type PrFileDiff,
} from '../web/gate-check.js'

function fd(filename: string, addedLines: string[] = [], patchPresent = true): PrFileDiff {
  return { filename, addedLines, patchPresent }
}

// ---------------------------------------------------------------------------
// A1 — path-based: agent-terminal.ts -> terminal-exec-exposure emitted
// ---------------------------------------------------------------------------
describe('A1 — agent-terminal.ts path triggers terminal-exec-exposure', () => {
  it('exact path match -> tag emitted', () => {
    const files = [fd('src/web/routes/agent-terminal.ts', ['const x = 1'])]
    expect(terminalExecTags(files)).toContain('terminal-exec-exposure')
  })

  it('classifyDiffRisk propagates HIGH level', () => {
    const files = [fd('src/web/routes/agent-terminal.ts', [])]
    const risk = classifyDiffRisk(files)
    expect(risk.tags).toContain('terminal-exec-exposure')
    expect(risk.level).toBe('high')
  })

  it('requiredSeatsForRisk includes chad for HIGH terminal tag', () => {
    const files = [fd('src/web/routes/agent-terminal.ts', [])]
    const risk = classifyDiffRisk(files)
    const seats = requiredSeatsForRisk(risk)
    expect(seats).toContain('chad')
  })
})

// ---------------------------------------------------------------------------
// A2 — content-based: writeOnly:false enables PTY write-mode -> tagged
// ---------------------------------------------------------------------------
describe('A2 — writeOnly:false content triggers terminal-exec-exposure', () => {
  it('writeOnly: false in ordinary file -> tag emitted', () => {
    const files = [fd('src/web/routes/session.ts', ['  writeOnly: false,'])]
    expect(terminalExecTags(files)).toContain('terminal-exec-exposure')
  })

  it('classifyDiffRisk HIGH for writeOnly:false', () => {
    const files = [fd('src/api/viewer.ts', ['const opts = { writeOnly: false }'])]
    const risk = classifyDiffRisk(files)
    expect(risk.tags).toContain('terminal-exec-exposure')
    expect(risk.level).toBe('high')
  })
})

// ---------------------------------------------------------------------------
// A3 — non-terminal PR: no path, no content match -> no tag
// ---------------------------------------------------------------------------
describe('A3 — non-terminal PR has no terminal-exec-exposure tag', () => {
  it('ordinary route file -> no tag', () => {
    const files = [fd('src/web/routes/kanban.ts', ['const x = 1'])]
    expect(terminalExecTags(files)).not.toContain('terminal-exec-exposure')
  })

  it('classifyDiffRisk does not emit tag for unrelated diff', () => {
    const files = [fd('src/web/routes/memories.ts', ['export async function foo() {}'])]
    const risk = classifyDiffRisk(files)
    expect(risk.tags).not.toContain('terminal-exec-exposure')
  })
})

// ---------------------------------------------------------------------------
// A4 — fail-direction: writeOnly:true (read-only) must NOT be tagged
// ---------------------------------------------------------------------------
describe('A4 — writeOnly:true (read-only mode) is not flagged', () => {
  it('writeOnly: true does not trigger the tag', () => {
    const files = [fd('src/web/routes/session.ts', ['  writeOnly: true,'])]
    expect(terminalExecTags(files)).not.toContain('terminal-exec-exposure')
  })
})

// ---------------------------------------------------------------------------
// A5 — content: node-pty reference
// ---------------------------------------------------------------------------
describe('A5 — node-pty reference in added lines triggers tag', () => {
  it("import 'node-pty' -> tagged", () => {
    const files = [fd('src/web/terminal-bridge.ts', ["import pty from 'node-pty'"])]
    expect(terminalExecTags(files)).toContain('terminal-exec-exposure')
  })

  it('pty.spawn( call -> tagged', () => {
    const files = [fd('src/util/spawn.ts', ['const p = pty.spawn(shell, [], opts)'])]
    expect(terminalExecTags(files)).toContain('terminal-exec-exposure')
  })
})

// ---------------------------------------------------------------------------
// A6 — content: xterm instantiation
// ---------------------------------------------------------------------------
describe('A6 — xterm reference triggers tag', () => {
  it('new xterm Terminal() -> tagged', () => {
    const files = [fd('src/web/public/terminal.ts', ['const term = new xterm.Terminal()'])]
    expect(terminalExecTags(files)).toContain('terminal-exec-exposure')
  })
})

// ---------------------------------------------------------------------------
// A7 — path: pty-bridge.ts under src/
// ---------------------------------------------------------------------------
describe('A7 — pty-* path under src/ triggers tag', () => {
  it('src/web/pty-bridge.ts path -> tagged', () => {
    const files = [fd('src/web/pty-bridge.ts', [])]
    expect(terminalExecTags(files)).toContain('terminal-exec-exposure')
  })

  it('scripts/pty-manager.py path -> tagged', () => {
    const files = [fd('scripts/pty-manager.py', [])]
    expect(terminalExecTags(files)).toContain('terminal-exec-exposure')
  })
})

// ---------------------------------------------------------------------------
// A8 — seat: terminal-exec-exposure alone forces chad into the required seats
// ---------------------------------------------------------------------------
describe('A8 — terminal-exec-exposure alone forces chad seat', () => {
  it('only terminal-exec-exposure tag -> chad required', () => {
    const files = [fd('src/web/routes/agent-terminal.ts', [])]
    const risk = classifyDiffRisk(files)
    expect(risk.tags).toEqual(expect.arrayContaining(['terminal-exec-exposure']))
    expect(requiredSeatsForRisk(risk)).toContain('chad')
  })
})
