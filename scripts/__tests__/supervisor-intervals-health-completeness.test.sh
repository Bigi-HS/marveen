#!/bin/bash
# Unit test for the two intervals.icu health ticks wired into fleet-supervisor.sh
# (card HEALTH-REFETCH, FIX 2):
#   - check_intervals_health_fetch       (3h throttle, reboot-safe cron replacement)
#   - check_intervals_health_staleness   (6h throttle, dash_alive gated)
#
# Mirrors supervisor-freshness-check.test.sh: source the supervisor with an
# ISOLATED store (the `BASH_SOURCE == $0` guard keeps the daemon loop off), stub
# dash_alive + log, and drive each check_* function directly in --dry-run so no
# python/network runs. Asserts the fire / throttle / re-arm cycle, that the
# staleness tick is suppressed when the dashboard is down (alert could not deliver
# anyway), and that the FETCH tick runs regardless of dashboard state (it only
# writes to the DB, no inter-agent delivery needed).
#
# Run: bash scripts/__tests__/supervisor-intervals-health-completeness.test.sh
set -u

INSTALL_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

FAIL=0
pass() { echo "  PASS: $1"; }
fail() { echo "  FAIL: $1"; FAIL=$((FAIL + 1)); }
assert_eq() { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1 (expected '$2', got '$3')"; fi; }

export FLEET_SUPERVISOR_STORE="$TMP/store"
mkdir -p "$FLEET_SUPERVISOR_STORE"
# shellcheck disable=SC1090
source "$INSTALL_DIR/scripts/fleet-supervisor.sh" --dry-run >/dev/null 2>&1

CAPTURE="$TMP/log.txt"
log() { echo "$*" >> "$CAPTURE"; }
now() { date +%s; }

# ===========================================================================
# PART A: check_intervals_health_fetch (fetcher, 3h throttle, NOT dash-gated)
# ===========================================================================
echo "check_intervals_health_fetch:"
FMARK="DRY-RUN would: intervals_health_fetcher.py"
FTS="$STATE_DIR/intervals-health-fetch.ts"
dash_alive() { return 0; }

rm -f "$FTS"; : > "$CAPTURE"
check_intervals_health_fetch
[ -f "$FTS" ] && pass "fresh tick writes .ts" || fail "fresh tick writes .ts"
grep -qF "$FMARK" "$CAPTURE" && pass "fresh tick fires (dry-run)" || fail "fresh tick fires (dry-run)"
first_ts="$(cat "$FTS")"

: > "$CAPTURE"
check_intervals_health_fetch
grep -qF "$FMARK" "$CAPTURE" \
  && fail "immediate re-call throttled (should NOT fire)" \
  || pass "immediate re-call throttled (does not fire)"
assert_eq ".ts unchanged while throttled" "$first_ts" "$(cat "$FTS")"

expired="$(( $(now) - 10801 ))"   # just over 3h
echo "$expired" > "$FTS"; : > "$CAPTURE"
check_intervals_health_fetch
grep -qF "$FMARK" "$CAPTURE" && pass "fires again after 3h window" || fail "fires again after 3h window"

# Fetcher is NOT gated on the dashboard (it only writes the DB).
dash_alive() { return 1; }
rm -f "$FTS"; : > "$CAPTURE"
check_intervals_health_fetch
grep -qF "$FMARK" "$CAPTURE" \
  && pass "fetch fires even when dashboard down" \
  || fail "fetch fires even when dashboard down"

# ===========================================================================
# PART B: check_intervals_health_staleness (watchdog, 6h throttle, dash-gated)
# ===========================================================================
echo "check_intervals_health_staleness:"
SMARK="DRY-RUN would: intervals-health-staleness-watchdog.py"
STS="$STATE_DIR/intervals-health-staleness.ts"
dash_alive() { return 0; }

rm -f "$STS"; : > "$CAPTURE"
check_intervals_health_staleness
[ -f "$STS" ] && pass "fresh tick writes .ts" || fail "fresh tick writes .ts"
grep -qF "$SMARK" "$CAPTURE" && pass "fresh tick fires (dry-run)" || fail "fresh tick fires (dry-run)"
s_first="$(cat "$STS")"

: > "$CAPTURE"
check_intervals_health_staleness
grep -qF "$SMARK" "$CAPTURE" \
  && fail "immediate re-call throttled (should NOT fire)" \
  || pass "immediate re-call throttled (does not fire)"
assert_eq ".ts unchanged while throttled" "$s_first" "$(cat "$STS")"

expired="$(( $(now) - 21601 ))"   # just over 6h
echo "$expired" > "$STS"; : > "$CAPTURE"
check_intervals_health_staleness
grep -qF "$SMARK" "$CAPTURE" && pass "fires again after 6h window" || fail "fires again after 6h window"
rearmed="$(cat "$STS")"
{ [ "$rearmed" -gt "$expired" ] && [ "$(( $(now) - rearmed ))" -lt 5 ]; } \
  && pass "throttle re-armed (.ts refreshed to ~now)" \
  || fail "throttle re-armed (.ts refreshed to ~now)"

# dashboard DOWN: staleness tick is suppressed (alert could not deliver)
dash_alive() { return 1; }
rm -f "$STS"; : > "$CAPTURE"
check_intervals_health_staleness
grep -qF "$SMARK" "$CAPTURE" \
  && fail "dash down suppresses tick (should NOT fire)" \
  || pass "dash down suppresses tick (does not fire)"
[ -f "$STS" ] && fail "dash down writes no .ts" || pass "dash down writes no .ts"

echo ""
if [ "$FAIL" -eq 0 ]; then echo "ALL PASS"; exit 0; else echo "$FAIL FAILED"; exit 1; fi
