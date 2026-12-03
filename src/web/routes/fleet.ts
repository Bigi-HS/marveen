// GET /api/fleet/health -- NoA-facing fleet-health snapshot (card 1153683c).
//
// OBSERVE-layer orchestrator situational-awareness: normalizes the LIVE
// watchdog/watchguard signals (interface-spec §2 S1..S4) into the one §4 JSON
// contract. Read-only -- no remediation, no new Boss-ping.
//
// Admin-scoped + FAIL-CLOSED: this exposes per-agent liveness/wedge/halt state
// (a fleet-topology side channel), so it is restricted to an admin/operator
// token. The gate uses the strict `!hasScope(identity?.scopes, ADMIN_SCOPE)`
// form -- NOT the operator-relay-exempt `identity && ...` form -- so an
// unauthenticated request (identity=undefined) is denied, not passed. Same
// pattern as the raw /api/guard-events endpoint.

import { hasScope, ADMIN_SCOPE } from '../agent-token-registry.js'
import { json } from '../http-helpers.js'
import { buildFleetHealthSnapshot } from '../fleet-health.js'
import type { RouteContext } from './types.js'

export async function tryHandleFleet(ctx: RouteContext): Promise<boolean> {
  const { res, path, method, identity } = ctx

  if (path !== '/api/fleet/health') return false
  if (method !== 'GET') { json(res, { error: 'Method not allowed' }, 405); return true }

  // Fail-closed: hasScope(undefined, ...) is false, so an anonymous/unauthenticated
  // caller is rejected. Do NOT rewrite as `identity && !hasScope(...)` -- that would
  // pass unauthenticated requests through the hole.
  if (!hasScope(identity?.scopes, ADMIN_SCOPE)) {
    json(res, { error: 'Forbidden: admin scope required' }, 403)
    return true
  }

  json(res, buildFleetHealthSnapshot())
  return true
}
