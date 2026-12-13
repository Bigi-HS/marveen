#!/usr/bin/env bash
# Behavioral guard for check_dash_wedge N-consecutive gate (card 72e24e6f).
#
# A single failed /api/agents deep-probe is usually a transient event-loop blip
# (better-sqlite3 WAL-lock during a heavy write burst) that self-clears by the
# next tick -- it does NOT need a restart. Alerting on it is the
# alert-false-alarm-audit "single dead probe" anti-pattern. check_dash_wedge now
# requires FLEET_DASH_WEDGE_N consecutive deep-probe failures before it pages
# marveen, and fires EXACTLY ONCE per wedge episode (at the threshold tick),
# resetting the streak on recovery.
#
# DoD cases locked here (detector-dod-gate):
#   (a) fail-once-then-ok      -> 0 alerts (transient blip is swallowed)
#   (b) N consecutive fails    -> exactly 1 alert (persistent wedge pages once)
#   (c) past-threshold silence -> still 1 alert total (no per-tick repeat)
#   (d) recovery after alert   -> "WEDGED resolved" log + count reset to 0
#   (e) env override N=2       -> threshold is configurable
#   (f) legacy string migration-> old "ok"/"wedged" state reads as 0, no crash
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PASS=0; FAIL=0
ok()  { PASS=$((PASS+1)); printf 'PASS  %s\n' "$1"; }
bad() { FAIL=$((FAIL+1)); printf 'FAIL  %s\n' "$1"; }

# Source the REAL supervisor (--dry-run returns before the daemon starts); this
# defines check_dash_wedge, dash_alive, dash_deep_probe, log and the STATE_DIR /
# STORE / CURL globals, which we repoint at a sandbox so the test is hermetic.
source "$ROOT/scripts/fleet-supervisor.sh" --dry-run >/dev/null 2>&1

SANDBOX="$(mktemp -d)"
trap 'rm -rf "$SANDBOX"' EXIT
STATE_DIR="$SANDBOX/state"; mkdir -p "$STATE_DIR"
STORE="$SANDBOX/store";     mkdir -p "$STORE"
printf 'test-token\n' > "$STORE/.dashboard-token"
ALERT_LOG="$SANDBOX/alerts.log"

# Fake curl: the alert path invokes "$CURL" ... POST /api/messages. Record each
# POST so we can count how many alerts fired. Any other curl use is a no-op.
FAKE_CURL="$SANDBOX/fake-curl"
cat > "$FAKE_CURL" <<'STUB'
#!/usr/bin/env bash
for a in "$@"; do
  case "$a" in */api/messages) echo alert >> "$ALERT_LOG"; break ;; esac
done
exit 0
STUB
chmod +x "$FAKE_CURL"
CURL="$FAKE_CURL"
export ALERT_LOG

# Health is always up; we script only the deep-probe outcome via DEEP_OK.
dash_alive()      { return 0; }
dash_deep_probe() { [ "${DEEP_OK:-1}" = 1 ]; }  # 1 = healthy, 0 = stalled

alerts()    { [ -f "$ALERT_LOG" ] && wc -l < "$ALERT_LOG" | tr -d ' ' || echo 0; }
reset_env() { rm -f "$ALERT_LOG" "$STATE_DIR/dash-wedge.state"; }
count()     { cat "$STATE_DIR/dash-wedge.state" 2>/dev/null || echo "(none)"; }

# (a) one transient fail then recovery -> no alert
reset_env
DEEP_OK=0 check_dash_wedge
DEEP_OK=1 check_dash_wedge
[ "$(alerts)" = "0" ] && ok "(a) single transient fail -> 0 alerts" \
  || bad "(a) single transient fail alerted ($(alerts))"

# (b) N (default 3) consecutive fails -> exactly 1 alert, fired at the 3rd tick
reset_env
DEEP_OK=0 check_dash_wedge   # 1/3
[ "$(alerts)" = "0" ] || bad "(b) alerted too early at 1/3"
DEEP_OK=0 check_dash_wedge   # 2/3
[ "$(alerts)" = "0" ] || bad "(b) alerted too early at 2/3"
DEEP_OK=0 check_dash_wedge   # 3/3 -> alert
[ "$(alerts)" = "1" ] && ok "(b) 3 consecutive fails -> exactly 1 alert at threshold" \
  || bad "(b) expected 1 alert at threshold, got $(alerts)"

# (c) staying wedged past threshold -> no additional alerts (once per episode)
DEEP_OK=0 check_dash_wedge   # 4/3
DEEP_OK=0 check_dash_wedge   # 5/3
[ "$(alerts)" = "1" ] && ok "(c) past-threshold ticks stay silent (still 1 alert)" \
  || bad "(c) re-alerted past threshold, total $(alerts)"

# (d) recovery after an alert -> resolved log + count reset to 0
REAL_LOG="$(declare -f log)"                          # save sourced log
log() { printf '%s\n' "$*" >> "$SANDBOX/log.out"; }   # capture resolved log
: > "$SANDBOX/log.out"
DEEP_OK=1 check_dash_wedge
if [ "$(count)" = "0" ] && grep -q "WEDGED resolved" "$SANDBOX/log.out"; then
  ok "(d) recovery resets count + logs resolved"
else
  bad "(d) recovery: count=$(count), log=$(cat "$SANDBOX/log.out")"
fi
eval "$REAL_LOG"                                       # restore sourced log

# (e) env override N=2 -> alerts at the 2nd consecutive fail
reset_env
FLEET_DASH_WEDGE_N=2 DEEP_OK=0 check_dash_wedge  # 1/2
[ "$(alerts)" = "0" ] || bad "(e) N=2 alerted too early at 1/2"
FLEET_DASH_WEDGE_N=2 DEEP_OK=0 check_dash_wedge  # 2/2 -> alert
[ "$(alerts)" = "1" ] && ok "(e) env override N=2 alerts at 2nd fail" \
  || bad "(e) N=2 expected 1 alert, got $(alerts)"

# (f) legacy string state ("wedged") migrates to 0 -> one fail = 1/3, no crash/alert
reset_env
printf 'wedged\n' > "$STATE_DIR/dash-wedge.state"
DEEP_OK=0 check_dash_wedge
if [ "$(count)" = "1" ] && [ "$(alerts)" = "0" ]; then
  ok "(f) legacy string state migrates to numeric 0 (counts 1/3, no alert)"
else
  bad "(f) legacy migration: count=$(count), alerts=$(alerts)"
fi

echo "----"
echo "PASS=$PASS FAIL=$FAIL"
[ "$FAIL" -eq 0 ]
