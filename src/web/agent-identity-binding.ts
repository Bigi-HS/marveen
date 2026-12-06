// Identity-binding decisions (card b1ce5118, design e7cf5444 §5.2-5.4).
//
// Pure decision helpers that the route layer and the auth gate consume. Kept
// free of http/db plumbing so the authorization logic -- the security-critical
// part -- is exhaustively unit-testable in isolation.
//
// Two enforcement points ship here, BOTH gated behind one env flag so the whole
// Tier-1 enforcement flips atomically and reversibly at rollout (C-BIND), never
// piecemeal:
//   - decideMessageFrom    : POST /api/messages `from` must equal the token id
//                            (gap b -- impersonation).
//   - decideMemoryMutation : DELETE/PUT /api/memories owner-only (gap a).
//
// The flag (ENFORCE_FROM_BINDING) defaults ON (card db9bc192, C-BIND): per-agent
// tokens are live fleet-wide (C-PRIMARY merged), so enforcement is now the
// correct production state. Set ENFORCE_FROM_BINDING=false ONLY in environments
// where per-agent tokens have not yet been provisioned. The flag is read ONLY
// from the process environment, NEVER from a request body or header (Chad #5):
// a compromised admin-scope agent must not be able to disable enforcement over
// the API.

import { sanitizeAgentIdent } from '../prompt-safety.js'
import {
  hasScope,
  safeResolveAgentIdentity,
  ADMIN_SCOPE,
  OPERATOR_AGENT_ID,
  type AgentIdentity,
} from './agent-token-registry.js'
import type Database from 'better-sqlite3'

// The curator scope that lets a non-owner mutate another agent's memory
// (Applegate's dedup/tiering role -- design §5.3).
const MEMORY_CURATE_SCOPE = 'memory:delete:any'

const TRUTHY = new Set(['on', '1', 'true', 'yes'])
const FALSY = new Set(['off', '0', 'false', 'no'])

// Is from_agent / owner enforcement on? ENV-ONLY by design (Chad #5). `env` is
// injectable for tests; production passes process.env.
// Default ON (db9bc192): absent/empty env var now means enforcement IS active.
// Set ENFORCE_FROM_BINDING=false only when per-agent tokens are not provisioned.
export function enforceFromBindingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const val = (env['ENFORCE_FROM_BINDING'] ?? '').trim().toLowerCase()
  if (FALSY.has(val)) return false
  return true // default ON: absent/empty/truthy/unrecognised all enforce (fail-safe)
}

// The mandatory startup log line (Chad #5): emitted once at boot so an operator
// can SEE whether enforcement is live. Without this, an env-less restart would
// silently disable enforcement with no signal. Grepped verbatim by the test.
export function fromBindingStatusLine(enabled: boolean): string {
  return `[auth] from_agent enforcement: ${enabled ? 'ON' : 'OFF'}`
}

// Boot-time emission of the enforcement status (Chad #5 mandatory). Extracted as
// a thin pure function -- taking the emit sink + env -- so the "logged at boot"
// guarantee is unit-tested without standing up the monitor-heavy server.
export function logFromBindingStatus(emit: (line: string) => void, env: NodeJS.ProcessEnv = process.env): void {
  emit(fromBindingStatusLine(enforceFromBindingEnabled(env)))
}

export type FromDecision = { ok: true; from: string } | { ok: false; status: number; error: string }

// Decide the effective `from_agent` for an inter-agent message.
//   flag OFF        -> legacy: trust the body `from` verbatim.
//   admin/operator  -> may impersonate (the body `from` stands; e.g. NoA relays
//                      a message as another agent).
//   agent + match   -> allowed; `from` pinned to the token id (so a missing or
//                      decorated `from` is derived, not rejected).
//   agent + mismatch -> 403.
// Normalization uses sanitizeAgentIdent so it agrees with the message router's
// matching (and keeps the existing @coordinator bypass class closed).
export function decideMessageFrom(
  identity: AgentIdentity,
  bodyFrom: string | undefined,
  enforce: boolean,
): FromDecision {
  if (!enforce) return { ok: true, from: bodyFrom ?? '' }
  if (hasScope(identity.scopes, ADMIN_SCOPE)) return { ok: true, from: bodyFrom ?? identity.agentId }
  const claimed = sanitizeAgentIdent(bodyFrom ?? '')
  const self = sanitizeAgentIdent(identity.agentId)
  if (!claimed || claimed === self) return { ok: true, from: identity.agentId }
  return { ok: false, status: 403, error: 'from must match the authenticated agent identity' }
}

// --- C-INTERIM (card 38bff392): detection-only from_agent mismatch logging ---
//
// Ships AHEAD of enforcement (C-BIND): surfaces the impersonation surface today
// without blocking, so the fleet keeps running on the shared token while we
// gather evidence before flipping ENFORCE_FROM_BINDING on.
//
// The detector REUSES decideMessageFrom(enforce=true) as its predicate rather
// than re-implementing the check. Two guarantees follow:
//   1. The C-INTERIM detector and the C-BIND enforcer share ONE condition, so
//      they can never drift (a separate check could flag a case the enforcer
//      would pass, or miss one it would block).
//   2. The admin exclusion is inherited: marveen's per-agent token is
//      source='agent' but admin:*-scoped (a legitimate impersonator); the admin
//      branch of decideMessageFrom excludes it, so a legit operator relay is not
//      logged as a mismatch.
// It is flag-INDEPENDENT: it always evaluates with enforce=true and only logs;
// real enforcement stays gated by ENFORCE_FROM_BINDING elsewhere.

export interface FromMismatch {
  tokenAgent: string
  asserted: string
}

// Return the mismatch descriptor when the token identity may NOT send as the
// asserted `from` (the exact condition decideMessageFrom would 403 on), else null.
export function detectFromMismatch(identity: AgentIdentity, bodyFrom: string | undefined): FromMismatch | null {
  const decision = decideMessageFrom(identity, bodyFrom, true)
  if (decision.ok) return null
  return { tokenAgent: identity.agentId, asserted: sanitizeAgentIdent(bodyFrom ?? '') }
}

// The stable, grep-able detection log line (gate-checkable like the boot log).
export function fromMismatchLogLine(m: FromMismatch): string {
  return `[auth] from_agent mismatch (detection-only): token_agent=${m.tokenAgent} asserted_from=${m.asserted}`
}

// Emit a detection line when (and only when) the send is an impersonation
// mismatch. Always safe to call -- a clean/derived/admin-relay send emits nothing.
export function logFromMismatch(
  emit: (line: string) => void,
  identity: AgentIdentity,
  bodyFrom: string | undefined,
): void {
  const m = detectFromMismatch(identity, bodyFrom)
  if (m) emit(fromMismatchLogLine(m))
}

export type MutationDecision = { ok: true } | { ok: false; status: number; error: string }

// Authorize a memory mutation (DELETE/PUT) against the row's owner.
//   flag OFF              -> legacy: always allowed (inert).
//   admin OR curator scope -> allowed for any owner.
//   owner === token id    -> allowed (own memory).
//   otherwise             -> 403.
export function decideMemoryMutation(
  identity: AgentIdentity,
  ownerAgentId: string,
  enforce: boolean,
): MutationDecision {
  if (!enforce) return { ok: true }
  if (hasScope(identity.scopes, ADMIN_SCOPE)) return { ok: true }
  if (hasScope(identity.scopes, MEMORY_CURATE_SCOPE)) return { ok: true }
  if (ownerAgentId === identity.agentId) return { ok: true }
  return { ok: false, status: 403, error: 'not authorized to modify this memory' }
}

// --- MG-SEC4 (card mg-sec4-caller-scoped-messages): caller-scoped /api/messages ---
//
// GET /api/messages and PUT /api/messages/:id used to trust a self-asserted query
// param / a bare token with zero caller-identity check, so any per-agent token
// could read another agent's conversation (MAJOR-1) or mutate any message's
// status (MAJOR-2). These two helpers port the owner-only decision style of
// decideMemoryMutation to the inter-agent message surface. BOTH are gated behind
// the same ENFORCE_FROM_BINDING flag so the whole Tier-1 enforcement flips
// atomically (flag OFF -> legacy pass-through; admin/operator -> always allowed,
// preserving the dashboard + fleet-ops shared-read exemption).

export type ReadScopeDecision = { ok: true } | { ok: false; status: number; error: string }

// Authorize a GET /api/messages read scoped to a target agent.
//   flag OFF              -> legacy: any requested scope allowed.
//   admin/operator        -> allowed for ANY agent (dashboard + fleet-ops shared
//                            read, e.g. dave reading marveen's conversation via the
//                            admin token -- MANDATORY exemption).
//   no target (own inbox) -> allowed; the caller is implicitly scoped to itself at
//                            the call site (requestedAgent falls back to the token id).
//   target === token id   -> allowed (own conversation).
//   otherwise             -> 403.
// Normalization uses sanitizeAgentIdent so it agrees with the message router's
// matching and the from-binding check (same identity grammar fleet-wide).
export function decideMessageReadScope(
  identity: AgentIdentity,
  requestedAgent: string | undefined,
  enforce: boolean,
): ReadScopeDecision {
  if (!enforce) return { ok: true }
  if (hasScope(identity.scopes, ADMIN_SCOPE)) return { ok: true }
  const target = sanitizeAgentIdent(requestedAgent ?? '')
  const self = sanitizeAgentIdent(identity.agentId)
  if (!target || target === self) return { ok: true }
  return { ok: false, status: 403, error: 'not authorized to read another agent\'s messages' }
}

// Authorize a PUT /api/messages/:id status mutation against the message recipient.
// Covers both the done/failed lifecycle (MG-SEC4) and the ack receipt (card
// 6e4cb7b3 GAP C): an ack is a RECIPIENT receipt, so routing it through the same
// recipient-ownership check keeps the sender (from_agent) from self-acking.
//   flag OFF              -> legacy: always allowed (inert).
//   admin/operator        -> allowed for any message.
//   recipient === token id -> allowed (the to-agent may mark its own inbound
//                             message done/failed/ack).
//   otherwise             -> 403.
export function decideMessageMutation(
  identity: AgentIdentity,
  toAgentId: string,
  enforce: boolean,
): MutationDecision {
  if (!enforce) return { ok: true }
  if (hasScope(identity.scopes, ADMIN_SCOPE)) return { ok: true }
  if (sanitizeAgentIdent(toAgentId) === sanitizeAgentIdent(identity.agentId)) return { ok: true }
  return { ok: false, status: 403, error: 'not authorized to modify this message' }
}

export interface GateInput {
  hasSession: boolean
  bearer: string | undefined
  db: Database.Database
  sharedToken: string
  now: number
  // True for a mutation (POST/PUT/DELETE/PATCH). Drives the expired-token split:
  // expired -> writes fail closed, reads stay permissive (design §5.7).
  isWrite: boolean
}

export type GateResult = { pass: true; identity: AgentIdentity } | { pass: false; status: number }

// Compose the auth-gate decision: resolve the request to an identity, applying
// the expired-token read/write split. A valid browser session is the operator
// identity (the UI is operator-privileged) without a registry read. Everything
// else routes through the fail-closed registry resolver.
export function resolveRequestIdentity(input: GateInput): GateResult {
  const { hasSession, bearer, db, sharedToken, now, isWrite } = input
  if (hasSession) {
    return { pass: true, identity: { agentId: OPERATOR_AGENT_ID, scopes: [ADMIN_SCOPE], source: 'operator' } }
  }
  const r = safeResolveAgentIdentity(db, bearer, sharedToken, now)
  if (r.kind === 'ok') return { pass: true, identity: r.identity }
  if (r.kind === 'expired') {
    // Writes fail closed; reads stay permissive during migration but carry no
    // scopes, so an expired token authenticates a GET yet authorizes nothing.
    if (isWrite) return { pass: false, status: 401 }
    return { pass: true, identity: { agentId: r.agentId, scopes: [], source: 'agent' } }
  }
  return { pass: false, status: 401 }
}
