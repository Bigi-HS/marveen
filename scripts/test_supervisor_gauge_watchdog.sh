#!/bin/bash
# Regression guard for card 47395edd: gauge was RETIRED 2026-11-27 (config moved
# to agents/_retired-20261127/gauge/; live agents/gauge/agent-config.json GONE).
# It must NOT be on the hardcoded always-on ensure_agent_watchdogs list -- doing so
# spawns agent-watchdog.sh gauge against a missing config, which defaults to
# sonnet-5-5, launches an identity-less agent-gauge, and crash-loops every ~10min.
#
# This REVERSES the prior card e1041db2 assertion (which re-added gauge based on a
# mis-diagnosed "gauge-down 11-28" that was in fact the retirement). If Gauge is
# ever revived (card c3b73d8f), restore agents/gauge/agent-config.json FIRST, then
# re-add gauge here AND flip this guard back.
#
# We source the REAL supervisor (--dry-run returns without running the daemon),
# point its globals at a sandbox, mock pgrep (nothing running) + log (capture),
# and drive the REAL ensure_agent_watchdogs in DRY_RUN mode -- which logs a
# "DRY-RUN would: start agent-watchdog.sh <n>" line per id it would start. We
# assert gauge is NOT among them (and the pre-existing radar/inkwell still are).
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PASS=0; FAIL=0
ok()  { PASS=$((PASS+1)); printf 'PASS  %s\n' "$1"; }
bad() { FAIL=$((FAIL+1)); printf 'FAIL  %s\n' "$1"; }

source "$ROOT/scripts/fleet-supervisor.sh" --dry-run >/dev/null 2>&1

TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/store" "$TMP/scripts"
# A real executable agent-watchdog.sh must exist for the -x guard to pass.
printf '#!/bin/bash\n:\n' > "$TMP/scripts/agent-watchdog.sh"
chmod +x "$TMP/scripts/agent-watchdog.sh"

# Point the supervisor globals at the sandbox; DRY_RUN=1 so no real spawn.
INSTALL_DIR="$TMP"; STORE="$TMP/store"; DRY_RUN=1

# No sleep-mode flag in the sandbox => is_sleep_eligible short-circuits false =>
# the always-on list is taken verbatim (no skips).
rm -f "$TMP/store/agent-sleep-mode.enabled"

RF="$TMP/loglines"
log() { printf '%s\n' "$*" >> "$RF"; }   # capture what the function would start
pgrep() { return 1; }                      # nothing already running -> all get started

: > "$RF"
ensure_agent_watchdogs
CAP="$(tr '\n' '|' < "$RF")"

case "$CAP" in
  *"DRY-RUN would: start agent-watchdog.sh gauge"*) bad "gauge IS watched by ensure_agent_watchdogs -- retired 11-27, must not be (got: '$CAP')" ;;
  *) ok "gauge NOT on the always-on ensure_agent_watchdogs list (retired 11-27)" ;;
esac
# Guard against a drive-by that drops a pre-existing always-on id.
case "$CAP" in
  *"DRY-RUN would: start agent-watchdog.sh radar"*) ok "radar still on the always-on list" ;;
  *) bad "radar dropped from ensure_agent_watchdogs (got: '$CAP')" ;;
esac
case "$CAP" in
  *"DRY-RUN would: start agent-watchdog.sh inkwell"*) ok "inkwell still on the always-on list" ;;
  *) bad "inkwell dropped from ensure_agent_watchdogs (got: '$CAP')" ;;
esac

echo "----"
echo "supervisor gauge-watchdog harness: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
