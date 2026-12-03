// Flotta-health aggregator -- pure compute core (card 1153683c).
//
// OBSERVE-layer: normalizes the already-LIVE watchdog/watchguard signals into a
// single NoA-facing health snapshot the orchestrator reads in real time. This is
// situational-awareness, NOT remediation -- it reads state, never acts.
//
// Wiring principle (interface-spec §3, dave's accepted proposal): every field
// derives from a mechanism's own DETERMINISTIC state (a DB row / a state-file),
// NOT from log-scrape of the supervisor's `WEDGED:inbox-stuck` line (brittle,
// log-rotation-dependent). This mirrors the need-aware-freshness lesson: read the
// mechanism's state, never an indirect log proxy.
//
// Signal sources (interface-spec §2, all LIVE -- only normalized here):
//   S1  channel-LESS inbox-stuck wedge   -> reproduced from agent_messages + alive
//                                           + NOT budget_paused (see §3 reproducer)
//   S2  channel-AGENT inbound starvation -> same overdue-unacked-inbox reproducer
//   S3  channel-pipe outbound mute       -> per-agent-pipe-watchdog state `alerted`
//                                           (card aa19b6e1 was not on the live board;
//                                           the live outbound-pipe-death detector is
//                                           src/web/per-agent-pipe-watchdog.ts, whose
//                                           deterministic `alerted` state IS S3's
//                                           meaning -- wired there, see defaultPipeMuted)
//   S4  halt-consumer                    -> autopilot throttle-halt marker presence
//                                           (store/autopilot-halt-<agent>.json)

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { STORE_DIR } from '../config.js'
import { listAgentNames } from './agent-config.js'
import { isAgentRunning } from './agent-process.js'
import { readAgentState as readPipeWatchdogState } from './per-agent-pipe-watchdog.js'
import { listAgentMessages, type AgentMessage } from '../db.js'

// Overdue threshold for an unacked inbound (interface-spec §3): aligned with the
// channelless-wedge 120s supervisor interval. A message younger than this is a
// transient in-flight delivery, not a wedge symptom.
export const OVERDUE_UNACKED_INBOX_THRESHOLD_S = 120

// S4 halt marker (scripts/autopilot/throttle.py `_ensure_marker`): a sticky,
// durable file written when the restart-throttle halts a crash-looping agent.
// Its PRESENCE is the deterministic halt state (the agent is held STOPPED until
// an explicit reset) -- we never parse the supervisor log for it.
function haltMarkerPath(agent: string): string {
  // Keep the path strictly alphanumeric so a malformed roster name can never
  // escape store/ (same guard the pipe-watchdog uses for its state files).
  const safe = agent.replace(/[^a-zA-Z0-9_-]/g, '')
  return join(STORE_DIR, `autopilot-halt-${safe}.json`)
}

// Signal codes surfaced per agent in the snapshot's `signals[]`.
export type FleetHealthSignal = 'S1' | 'S2' | 'S3' | 'S4'

export interface AgentHealth {
  agent: string
  alive: boolean
  wedged: boolean
  budget_paused: boolean
  overdue_unacked_inbox: number
  halt: number
  signals: FleetHealthSignal[]
}

export interface FleetHealthSummary {
  wedged: number
  halted: number
  muted_pipes: number
  worst: 'ok' | 'degraded' | 'down'
}

export interface FleetHealthSnapshot {
  ts: number
  agents: AgentHealth[]
  summary: FleetHealthSummary
}

// Injectable state readers (production defaults below). The surrounding code's
// idiom (per-agent-pipe-watchdog SweepDeps, continuity-budget BudgetMap) is to
// pass pure deps so the compute core is testable WITHOUT a real fleet, real tmux,
// or any NODE_ENV test-knob reachable in prod. Production wiring uses the defaults.
export interface FleetHealthDeps {
  /** Roster of agent ids to assess. */
  listAgents: () => string[]
  /** Deterministic aliveness: the agent's tmux session exists (no log-scrape). */
  isAlive: (agent: string) => boolean
  /** S4: the throttle-halt marker exists for this agent (sticky STOP state). */
  haltMarkerExists: (agent: string) => boolean
  /** S3: the per-agent outbound-pipe watchdog has `alerted` this agent's pipe dead. */
  pipeMuted: (agent: string) => boolean
  /** Recent inter-agent messages (newest first), the source for the inbox reproducer. */
  recentMessages: () => AgentMessage[]
  /** Epoch seconds "now" (injectable for deterministic tests). */
  now: () => number
}

function defaultHaltMarkerExists(agent: string): boolean {
  try {
    readFileSync(haltMarkerPath(agent), 'utf-8')
    return true
  } catch {
    return false
  }
}

function defaultPipeMuted(agent: string): boolean {
  // `alerted` is set true only after the watchdog has confirmed the outbound
  // Telegram MCP-pipe dead for N consecutive cycles AND the dashboard was up --
  // the deterministic "outbound pipe muted" state (card aa19b6e1 semantics).
  return readPipeWatchdogState(agent).alerted === true
}

export const DEFAULT_FLEET_HEALTH_DEPS: FleetHealthDeps = {
  listAgents: listAgentNames,
  isAlive: isAgentRunning,
  haltMarkerExists: defaultHaltMarkerExists,
  pipeMuted: defaultPipeMuted,
  recentMessages: () => listAgentMessages(500),
  now: () => Math.floor(Date.now() / 1000),
}

// §3 deterministic query-reproducer: count the overdue, unacked inbound messages
// addressed to `agent`.
//
//   overdue_unacked_inbox(agent) :=
//     EXISTS row WHERE to=agent AND (delivered_at IS NULL OR not-yet-acked)
//     AND age > THRESHOLD
//
// Mapping to the live agent_messages schema (no literal `ack` column): an
// ack-expecting message is UNACKED until its status reaches 'done' (the delivery
// ACK protocol, card 1a99b7e2). So "undelivered OR unacked" =
//   delivered_at IS NULL  OR  (ack_expected=1 AND status != 'done').
// A failed message is terminal (abandoned by the retry policy), not a live wedge
// symptom, so it is excluded.
export function overdueUnackedInbox(
  agent: string,
  messages: AgentMessage[],
  nowS: number,
  thresholdS: number = OVERDUE_UNACKED_INBOX_THRESHOLD_S,
): number {
  let count = 0
  for (const m of messages) {
    if (m.to_agent !== agent) continue
    if (m.status === 'failed') continue
    const undelivered = m.delivered_at === null || m.delivered_at === undefined
    const ackPending = m.ack_expected === 1 && m.status !== 'done'
    if (!undelivered && !ackPending) continue
    if (nowS - m.created_at <= thresholdS) continue  // too young -> transient, not a wedge
    count++
  }
  return count
}

// §3 reproducer: agent_inbox_wedged(agent) :=
//   alive AND idle_at_empty_prompt AND NOT budget_paused AND overdue_unacked_inbox.
//
// `idle_at_empty_prompt` has NO deterministic DB/state source (it requires pane
// inspection, which the §3 wiring principle forbids). We therefore omit it and
// fail toward DETECTING the wedge: an alive, non-paused agent sitting on an
// overdue unacked inbound IS reported wedged. This is the safe assertion
// direction for a wedge OBSERVER -- the dangerous miss is a silently-swallowed
// real wedge, so we never mask one on an un-observable idle sub-signal.
export function agentInboxWedged(
  alive: boolean,
  budgetPaused: boolean,
  overdueUnacked: number,
): boolean {
  return alive && !budgetPaused && overdueUnacked > 0
}

// Aggregate the per-agent healths into the one-glance fleet level. Worst-of:
//   down     = any agent halted (throttle-stopped, needs operator intervention)
//   degraded = any agent wedged or any outbound pipe muted (observe / recoverable)
//   ok       = nothing flagged
function aggregateWorst(agents: AgentHealth[]): 'ok' | 'degraded' | 'down' {
  let worst: 'ok' | 'degraded' | 'down' = 'ok'
  for (const a of agents) {
    if (a.halt > 0) return 'down'  // a halt is the most severe -> short-circuit
    if (a.wedged || a.signals.includes('S3')) worst = 'degraded'
  }
  return worst
}

// Build the full NoA-facing snapshot (interface-spec §4). Pure over its deps.
export function buildFleetHealthSnapshot(
  deps: FleetHealthDeps = DEFAULT_FLEET_HEALTH_DEPS,
): FleetHealthSnapshot {
  const nowS = deps.now()
  const messages = deps.recentMessages()
  const agents: AgentHealth[] = deps.listAgents().map((agent) => {
    const alive = deps.isAlive(agent)
    const halted = deps.haltMarkerExists(agent)
    const budgetPaused = halted  // a throttle-halt holds the agent STOPPED = paused
    const overdue = overdueUnackedInbox(agent, messages, nowS)
    const wedged = agentInboxWedged(alive, budgetPaused, overdue)
    const pipeMuted = deps.pipeMuted(agent)

    const signals: FleetHealthSignal[] = []
    // S1/S2 share the one overdue-unacked-inbox reproducer (channelless vs
    // channel-agent starvation); a positive wedge surfaces both.
    if (wedged) { signals.push('S1'); signals.push('S2') }
    if (pipeMuted) signals.push('S3')
    if (halted) signals.push('S4')

    return {
      agent,
      alive,
      wedged,
      budget_paused: budgetPaused,
      overdue_unacked_inbox: overdue,
      halt: halted ? 1 : 0,
      signals,
    }
  })

  const summary: FleetHealthSummary = {
    wedged: agents.filter((a) => a.wedged).length,
    halted: agents.filter((a) => a.halt > 0).length,
    muted_pipes: agents.filter((a) => a.signals.includes('S3')).length,
    worst: aggregateWorst(agents),
  }

  return { ts: nowS, agents, summary }
}
