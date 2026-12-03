#!/bin/bash
# Tests scripts/deploy-channel-probe.py -- the Step 10 channel-monitor presence
# probe extracted from deploy.sh.
#
# Why this exists: the inline heredoc matched the orchestrator record on the
# DEAD `agent_id` field and printed the DEAD `channel_healthy` field. The live
# /api/agents/health shape (src/web/agent-health.ts, AgentHealthFacts /
# AgentChannelState) carries neither: the record key is `name`, and channel
# health is `channel.{intentionallyEnabled,hasToken}`. Against the current
# shape the stale probe always fell through to the not-found sentinel, so
# Step 10 raised a false WARN even on a healthy pipe. These fixtures lock the
# new-shape contract and prove a stale-shape payload is NOT matched.
#
# Run: bash scripts/__tests__/deploy-channel-probe.test.sh
set -u

DIR="$(cd "$(dirname "$0")/.." && pwd)"
PROBE="$DIR/deploy-channel-probe.py"

FAIL=0
pass() { echo "  PASS: $1"; }
fail() { echo "  FAIL: $1"; FAIL=$((FAIL + 1)); }

# probe <json> <agent-name> -> presence string on stdout
probe() {
  printf '%s' "$1" | python3 "$PROBE" "$2" --stdin
}

echo "deploy-channel-probe.py presence"

# --- 1. new-shape healthy record (enabled + token) -> "true"
NEW_HEALTHY='[{"name":"noa","alive":true,"channel":{"provider":"telegram","intentionallyEnabled":true,"hasToken":true}}]'
out=$(probe "$NEW_HEALTHY" noa)
[ "$out" = "true" ] \
  && pass "new-shape enabled+token -> true" \
  || fail "expected 'true', got '$out'"

# --- 2. new-shape enabled but NO token -> "false"
NEW_NOTOKEN='[{"name":"noa","alive":true,"channel":{"provider":"telegram","intentionallyEnabled":true,"hasToken":false}}]'
out=$(probe "$NEW_NOTOKEN" noa)
[ "$out" = "false" ] \
  && pass "new-shape enabled but no token -> false" \
  || fail "expected 'false', got '$out'"

# --- 3. new-shape disabled -> "false"
NEW_DISABLED='[{"name":"noa","alive":true,"channel":{"provider":null,"intentionallyEnabled":false,"hasToken":false}}]'
out=$(probe "$NEW_DISABLED" noa)
[ "$out" = "false" ] \
  && pass "new-shape disabled -> false" \
  || fail "expected 'false', got '$out'"

# --- 4. record not found -> non-boolean sentinel (shell gate must leave pipe_ok=0)
out=$(probe "$NEW_HEALTHY" nonexistent)
if [ "$out" != "true" ] && [ "$out" != "false" ] && [ -n "$out" ]; then
  pass "missing record -> non-boolean sentinel ('$out')"
else
  fail "missing record must yield a non-boolean sentinel, got '$out'"
fi

# --- 5. STALE shape (agent_id + channel_healthy, no name/channel) must NOT be
#        matched -> sentinel, never a boolean. This is the exact regression:
#        the old probe treated this payload as the orchestrator and returned a
#        truthy value; the fixed probe must not find a `name` match.
STALE='[{"agent_id":"noa","channel_healthy":true}]'
out=$(probe "$STALE" noa)
if [ "$out" != "true" ] && [ "$out" != "false" ] && [ -n "$out" ]; then
  pass "stale agent_id/channel_healthy shape -> sentinel, not matched ('$out')"
else
  fail "stale shape must NOT match on name, got '$out'"
fi

# --- 6. object-wrapped payload {"agents":[...]} also parsed
WRAPPED='{"agents":[{"name":"noa","alive":true,"channel":{"intentionallyEnabled":true,"hasToken":true}}]}'
out=$(probe "$WRAPPED" noa)
[ "$out" = "true" ] \
  && pass "object-wrapped {agents:[...]} parsed -> true" \
  || fail "expected 'true' for wrapped payload, got '$out'"

echo
if [ "$FAIL" -gt 0 ]; then echo "FAILED ($FAIL)"; exit 1; fi
echo "OK"
