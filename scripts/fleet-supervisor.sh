#!/bin/bash
# fleet-supervisor.sh -- always-on fleet keeper for WSL (no systemd).
#
# WHY THIS EXISTS
# On a normal host, systemd --user timers (Linux) or LaunchAgents (macOS) keep
# the dashboard + channels session alive and tick the watchdogs. This WSL box
# has systemd DISABLED (systemctl is "offline"), so none of that machinery runs:
# nothing restarts a crashed dashboard, nothing relaunches the channels session
# when it fully dies, and nothing schedules channel-watchdog.sh. After a sleep
# or a Windows/WSL reboot the whole fleet stays down until a human intervenes
# (the 2026-06-04 "Genesis elnemulas" incident: Telegram MCP pipe died on a ~9h
# sleep and needed a manual /mcp).
#
# This supervisor is that missing supervision layer. One always-on loop,
# launched at WSL boot via /etc/wsl.conf [boot] (see scripts/fleet-boot.sh).
#
# WHAT IT OWNS  (detect-and-START only -- it NEVER kills a healthy component)
#   1. DASHBOARD  -- tmux session "<main>" running `node dist/index.js`,
#                    listening on 127.0.0.1:3420. Down => relaunch.
#                    The dashboard's own in-process channel-monitor then
#                    supervises the sub-agents (Dave, Buster), so keeping the
#                    dashboard up indirectly keeps the sub-agents up.
#   2. CHANNELS   -- tmux session "<main>-channels" (the main agent / Genesis).
#                    Absent  => relaunch via channels.sh.
#                    Present => tick channel-watchdog.sh, which respawns the
#                    pane if the Telegram MCP pipe is wedged/dead (the thing
#                    that bit us on the sleep). channel-watchdog has its own
#                    staleness/grace/backoff, so calling it every tick is safe.
#   3. DAVE WATCHDOG -- ensure scripts/dave-watchdog.sh is running (it is the
#                    loose loop that revives agent-dave; not systemd-managed).
#
# TOKEN EXHAUSTION
# When the Anthropic budget is spent, a freshly launched claude/dashboard exits
# almost immediately. Each component has a rapid-exit backoff: after a launch we
# require the thing to survive a settle window; consecutive fast failures push
# the next retry out to RETRY_MAX_SECONDS (30 min). The memoria-heartbeat is the
# token-probe -- when budget returns, the next relaunch sticks and the backoff
# resets. No human action needed.
#
# SAFETY
#   * Single instance via flock.
#   * --dry-run logs intended actions without executing (for sandbox tests).
#   * --once runs a single tick and exits (for cron / manual verification).
#   * It only ever STARTS things that are missing; a fully healthy fleet => no-op.
#
# USAGE
#   scripts/fleet-supervisor.sh            # daemon loop (default)
#   scripts/fleet-supervisor.sh --once     # single tick, exit
#   scripts/fleet-supervisor.sh --dry-run  # log-only, no side effects (implies loop unless --once)

set -u

INSTALL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# STORE is env-overridable (like MAIN_AGENT_ID / DASH_PORT) so a test can isolate
# all supervisor state (STATE_DIR, logs) into a temp dir without touching the live
# store. Live runs leave it unset and use the install store.
STORE="${FLEET_SUPERVISOR_STORE:-$INSTALL_DIR/store}"
LOG="$STORE/fleet-supervisor.log"
LOCK="$STORE/.fleet-supervisor.lock"
STATE_DIR="$STORE/.fleet-supervisor"

# Resolve the live fleet DB the supervisor reads (agent_messages, ...). Mirrors
# resolveNoaDbPath (src/db-path.ts) and the python hooks (ledger_lib._resolve_live_db):
# an explicit NOA_DB_PATH override wins when it names a `.db` under the install
# root; otherwise the STORE-relative live default `noa.db`. Post-cutover the
# frozen legacy claudeclaw.db is NEVER the default -- reading it here would query
# a stale agent_messages table and blind the idle-nudge watchdog to live
# obligations (split-brain, card 57480c07). STORE-relative default keeps test
# isolation (FLEET_SUPERVISOR_STORE) intact; a bad override fails open to the
# live default, never to the frozen db.
resolve_live_db() {
  local raw="${NOA_DB_PATH:-}"
  # Trim leading/trailing whitespace (mirrors the python .strip()).
  raw="${raw#"${raw%%[![:space:]]*}"}"
  raw="${raw%"${raw##*[![:space:]]}"}"
  if [ -n "$raw" ]; then
    local candidate
    case "$raw" in
      /*) candidate="$raw" ;;
      *)  candidate="$INSTALL_DIR/$raw" ;;
    esac
    case "$candidate" in
      *..*) : ;;                                    # parent-dir traversal -> reject
      # Frozen legacy split-brain DB -> NEVER selectable, even as an explicit
      # override (OPS/b7f9792b). The accept-glob below is `"$INSTALL_DIR"/*.db`
      # and a case-glob `*` matches `/` too, so without this guard an override
      # like NOA_DB_PATH=store/claudeclaw.db (any depth under the root) would be
      # accepted and point agent_messages / sg_should_wake reads at the stale
      # cutover-frozen DB (fail-open to split-brain). Reject by basename at any
      # depth; falls through to the safe $STORE/noa.db default. See
      # lesson-shell-case-glob-star-matches-slash-1002.
      */claudeclaw.db|claudeclaw.db) : ;;
      "$INSTALL_DIR"/*.db) printf '%s' "$candidate"; return 0 ;;
    esac
    # invalid override (bad suffix / outside root) -> fall through to safe default
  fi
  printf '%s' "$STORE/noa.db"
}

TICK_SECONDS=60
SETTLE_SECONDS=8            # how long a freshly launched component must survive
RETRY_BASE_SECONDS=30       # first backoff after a rapid failure
RETRY_MAX_SECONDS=$((30*60))  # cap: token-exhaustion long-wait
# WAKE-STORM GUARD (OPS/96ef336a): max new watchdog spawns per tick to prevent
# thundering-herd load spikes (e.g. 6 sleep-pool agents waking simultaneously).
# Env-overridable for tests. Default=3: covers an orderly wake-wave without a
# multi-minute lag for large (14+) always-on pools (most are already running).
MAX_FRESH_STARTS_PER_TICK="${FLEET_MAX_FRESH_STARTS:-3}"
# Path to loadavg file and nproc; overridable for tests.
_FLEET_LOADAVG_FILE="${FLEET_LOADAVG_FILE:-/proc/loadavg}"
_FLEET_NPROC="${FLEET_NPROC:-$(nproc 2>/dev/null || echo 2)}"
# Consolidated wedge sweep interval (seconds). Env-overridable for tests.
FLEET_WEDGE_SWEEP_INTERVAL="${FLEET_WEDGE_SWEEP_INTERVAL:-300}"
# Hibiki token-free daily push: minimum seconds between push invocations from the
# tick loop (the push script is itself idempotent; this only bounds how often we
# spawn python). Matches the old cron cadence. Env-overridable for tests.
HIBIKI_PUSH_THROTTLE_SECONDS="${HIBIKI_PUSH_THROTTLE_SECONDS:-300}"
# To-Do freshness heartbeat + auth-token expiry monitor (cards 9ad7334e + 540511e1).
# Both used to run from the WSL OS cron daemon, which has no systemd here: it dies
# on reboot and can silently die mid-session (the literal ~6-week silence of the
# token-expiry cron). Both detector scripts are idempotent (per-owner alert
# suppression / per-level escalation state), so the always-on supervisor is a
# strictly better host -- it self-heals on the next tick instead of staying mute.
# The throttles below only bound how often we spawn python. Env-overridable for tests.
FRESHNESS_CHECK_THROTTLE_SECONDS="${FRESHNESS_CHECK_THROTTLE_SECONDS:-3600}"          # hourly, matches old cron
TOKEN_EXPIRY_CHECK_THROTTLE_SECONDS="${TOKEN_EXPIRY_CHECK_THROTTLE_SECONDS:-86400}"   # daily, matches old cron
# Delivery-abandonment sentinel consumer (card d37df625): minimum seconds
# between reader invocations from the tick loop. The CLI is idempotent (a cursor
# file dedupes already-escalated drops); this only bounds how often we spawn
# node. 60s keeps the silent-drop -> operator-ping latency to about a minute.
DELIVERY_SENTINEL_THROTTLE_SECONDS="${DELIVERY_SENTINEL_THROTTLE_SECONDS:-60}"
# Same throttle for the delivery ACK-overdue consumer (card 1a99b7e2). Its CLI
# is idempotent (own cursor + first-run baseline), so this only bounds node spawns.
DELIVERY_ACK_THROTTLE_SECONDS="${DELIVERY_ACK_THROTTLE_SECONDS:-60}"
# Idle-nudge watchdog (card 5899286b): sweep interval + grace period (env-overridable for tests).
# GATED: file absent = fully inert. Activate only after Thor's fixture harness (845750ad) proves
# the pane-state detector does not false-positive on thinking/done agents.
IDLE_NUDGE_THROTTLE_SECONDS="${IDLE_NUDGE_THROTTLE_SECONDS:-300}"   # 5 min between sweeps
IDLE_NUDGE_GRACE_SECONDS="${IDLE_NUDGE_GRACE_SECONDS:-300}"          # idle for 5 min before nudge
IDLE_NUDGE_LOOKBACK_SECONDS="${IDLE_NUDGE_LOOKBACK_SECONDS:-21600}"  # 6 h obligation window
# STATIC nudge text -- content MUST be a hard-coded constant; never derived from DB/user
# data (Chad security requirement: send-keys is an injection surface; a static string
# eliminates dynamic content as an attack vector).
IDLE_NUDGE_TEXT="Please continue your current task."
# CLI version watch (card b1739f30): how often to compare `claude --version` against the
# stored baseline. 1-hour default keeps alert latency short without flooding the API.
CLI_VERSION_CHECK_THROTTLE_SECONDS="${CLI_VERSION_CHECK_THROTTLE_SECONDS:-3600}"
# Hot-cache auto-refresh (card fedb4b5f Phase 2): how often to SPAWN the refresher.
# The script self-throttles per agent (mtime, ~4h) and is idempotent, so this only
# bounds python spawns -- 30 min keeps a freshly-due cache picked up promptly.
HOT_CACHE_REFRESH_THROTTLE_SECONDS="${HOT_CACHE_REFRESH_THROTTLE_SECONDS:-1800}"
# Channel-LESS inbox-wedge scan (card 74655583 / OPS-202): detect agents that are
# idle at the empty prompt while inter-agent messages pile up undelivered.
# This is the bash G5-equivalent for channel-LESS agents (rackham/blackbeard/radar/etc.)
# -- the TypeScript G5 staged-wedge probe in channel-monitor only covers channel agents.
# Interval env-overridable for tests. Default 120s (check every 2 minutes).
CHANNELLESS_INBOX_WEDGE_INTERVAL="${CHANNELLESS_INBOX_WEDGE_INTERVAL:-120}"
# Agent list env-overridable for tests (FLEET_TEST_CHANNELLESS_AGENTS).
CHANNELLESS_AGENTS_DEFAULT="radar inkwell gelim gourmet"

DRY_RUN=0
ONCE=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --once)    ONCE=1 ;;
    *) echo "unknown arg: $arg" >&2; exit 2 ;;
  esac
done

mkdir -p "$STORE" "$STATE_DIR"

# Full PATH so bun/node/claude/tmux resolve identically to channels.sh, whether
# we were launched from a login shell or the bare /etc/wsl.conf [boot] context.
export PATH="$HOME/.npm-global/bin:/opt/homebrew/bin:$HOME/.bun/bin:/home/linuxbrew/.linuxbrew/bin:$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin"
# Pin CLI version-watch to the system binary so npm auto-updates can never
# cause spurious drift events. All per-agent watchdogs already hardcode
# /usr/bin/claude; this aligns the supervisor's cli-version-check to the same
# binary. Override at runtime with CLAUDE_BIN_OVERRIDE if the system path changes.
# (card a8f36180)
export CLAUDE_BIN_OVERRIDE="${CLAUDE_BIN_OVERRIDE:-/usr/bin/claude}"

# Scrub tmux's own socket env var. If the supervisor is launched from inside a
# tmux pane (e.g. a manual run, or relaunched by channels.sh), an inherited
# $TMUX makes `tmux new-session` try to nest and makes our tmux calls bind to
# the wrong server. Unsetting it forces a clean client to the default socket --
# the same reason channels.sh does it. (Also: never name a var TMUX -- it would
# re-pollute this very env var and break has-session.)
unset TMUX

TMUX_BIN="$(command -v tmux || true)"
NODE="$(command -v node || true)"
CURL="$(command -v curl || true)"

# Shared pane idle/working classifier (card 089e78db, FINDING-2). Same source of
# truth as sleep-agent-watchdog.sh so idle detection can never diverge. Sourced
# AFTER TMUX_BIN so pane_capture_classify picks it up. Warn-and-continue on
# failure -- the supervisor is the fleet's respawn brain and must never exit for a
# degraded opt-in (idle-nudge is flag-gated and inert by default).
# shellcheck source=scripts/lib/pane-idle.sh
. "$INSTALL_DIR/scripts/lib/pane-idle.sh" 2>/dev/null \
  || echo "WARN: pane-idle.sh source failed; idle-nudge pane detection degraded" >&2

# sleep-guard.sh provides the canonical wake-obligation predicate sg_should_wake
# (undelivered msg OR in_progress card OR due task), mirrored by the sleep-mode
# watchdog. fleet_wedge_sweep uses it so a channel-less sleep-managed agent that
# is briefly session-alive with a usage-limit/Press-Enter pane but ZERO
# wake-obligation is not mis-flagged as wedged (card OPS/aec0be4a; same
# managed-sleep != down fix as OPS-247/0c6f8263 on the deploy-verify path). It
# defines ONLY pure functions + self-defaulting `: "${SG_*:=...}"` tunables, so
# sourcing has no side effect; degrade safe if absent (sweep falls back to the
# pane-only classification, i.e. the pre-aec0be4a behaviour).
# shellcheck source=scripts/lib/sleep-guard.sh
. "$INSTALL_DIR/scripts/lib/sleep-guard.sh" 2>/dev/null \
  || echo "WARN: sleep-guard.sh source failed; wedge-sweep sleep-awareness degraded" >&2

# detector-common.sh provides the shared wedge-detector primitives (W1/c2f7904b):
# strike_gate (2-strike + confirmed-latch), strike_clear, effect_drain_check and
# the dual-arm instrument_check. fleet_wedge_sweep's G6 arm is migrated onto these
# (card 9644ed7c) behind DETECTOR_COMMON_ENABLED (ships INERT: flag=0 keeps the
# legacy inline behaviour, one canary flip activates the migrated family) so every
# detector arm shares ONE audited persistence + effect-corroboration implementation
# instead of per-arm inline copies. The primitives
# call a caller-provided log() (late-bound via command -v, so sourcing before
# log() is defined below is safe) and effect_drain_check() uses resolve_live_db()
# from this scope. Degrade-safe: on a source failure the G6 arm falls back to its
# inline 2-strike path (command -v strike_gate guards every call site).
# shellcheck source=lib/detector-common.sh
. "$INSTALL_DIR/lib/detector-common.sh" 2>/dev/null \
  || echo "WARN: detector-common.sh source failed; shared detector primitives unavailable" >&2

# Write to stderr only. The daemon (fleet-boot.sh) and cron invocations redirect
# stderr into $LOG, so a single channel avoids the tee+redirect double-logging.
log() { echo "$(date '+%Y-%m-%d %H:%M:%S') [fleet-supervisor] $*" >&2; }

# --- resolve main agent id (rename-independent) ---
# Explicit MAIN_AGENT_ID env wins (lets a dry-run target a sandbox id without
# touching the live fleet); otherwise read the install .env; else fall back.
MAIN_AGENT_ID="${MAIN_AGENT_ID:-$(grep -E '^MAIN_AGENT_ID=' "$INSTALL_DIR/.env" 2>/dev/null | head -1 | cut -d= -f2-)}"
MAIN_AGENT_ID="${MAIN_AGENT_ID:-noa}"
MAIN_AGENT_ID="${MAIN_AGENT_ID//[^a-zA-Z0-9_-]/}"
DASH_SESSION="$MAIN_AGENT_ID"
CHAN_SESSION="${MAIN_AGENT_ID}-channels"
DASH_PORT="${DASH_PORT:-3420}"   # env-overridable (e.g. point at a closed port to sim dashboard-down)

# --- per-component backoff -------------------------------------------------
# State files: <STATE_DIR>/<comp>.fails (consecutive rapid failures),
#              <STATE_DIR>/<comp>.next  (epoch before which we won't retry).
backoff_blocked() {            # comp -> 0 if we may act, 1 if still backing off
  local comp="$1" nextf="$STATE_DIR/$1.next" now next
  now=$(date +%s)
  [ -f "$nextf" ] || return 0
  next=$(cat "$nextf" 2>/dev/null || echo 0); case "$next" in (*[!0-9]*|'') next=0;; esac
  [ "$now" -ge "$next" ] && return 0 || return 1
}
backoff_note_launch() {        # comp -- remember when we launched, for settle check
  date +%s > "$STATE_DIR/$1.launched"
}
backoff_register_failure() {   # comp -- escalate next-retry delay
  local comp="$1" failf="$STATE_DIR/$1.fails" fails delay
  fails=$(cat "$failf" 2>/dev/null || echo 0); case "$fails" in (*[!0-9]*|'') fails=0;; esac
  fails=$((fails+1)); echo "$fails" > "$failf"
  delay=$(( RETRY_BASE_SECONDS * (1 << (fails-1)) ))
  [ "$delay" -gt "$RETRY_MAX_SECONDS" ] && delay=$RETRY_MAX_SECONDS
  echo $(( $(date +%s) + delay )) > "$STATE_DIR/$comp.next"
  log "$comp: launch failed/rapid-exit (#$fails) -- next retry in ${delay}s"
  crash_alert_if_warranted "$comp"
}
backoff_reset() {              # comp -- healthy: clear failure state
  rm -f "$STATE_DIR/$1.fails" "$STATE_DIR/$1.next" 2>/dev/null || true
}
# Crash alert (card aa45edc9): Telegram Bot API alert when dashboard rapid-exits
# CRASH_ALERT_THRESHOLD times consecutively. Throttled to one alert per 3h.
# Token cascade: forge bot -> chad bot -> root .env (same as cli-version-watch).
CRASH_ALERT_THRESHOLD="${CRASH_ALERT_THRESHOLD:-3}"
CRASH_ALERT_THROTTLE_SECONDS="${CRASH_ALERT_THROTTLE_SECONDS:-10800}"
crash_alert_if_warranted() {   # comp
  local comp="$1"
  local failf="$STATE_DIR/$comp.fails" fails
  fails=$(cat "$failf" 2>/dev/null || echo 0); case "$fails" in (*[!0-9]*|'') fails=0;; esac
  [ "$fails" -lt "$CRASH_ALERT_THRESHOLD" ] && return 0
  local alertf="$STATE_DIR/$comp.crash-alert.next" now next
  now=$(date +%s)
  next=0; [ -f "$alertf" ] && { next=$(cat "$alertf" 2>/dev/null || echo 0); case "$next" in (*[!0-9]*|'') next=0;; esac; }
  [ "$next" -gt "$now" ] && return 0
  echo $(( now + CRASH_ALERT_THROTTLE_SECONDS )) > "$alertf"
  if [ "$DRY_RUN" -eq 1 ]; then
    log "DRY-RUN would: send crash-alert Telegram for $comp (#$fails rapid exits)"
    return 0
  fi
  local env_file token
  for env_file in \
    "$INSTALL_DIR/agents/forge/.claude/channels/telegram/.env" \
    "$INSTALL_DIR/agents/chad/.claude/channels/telegram/.env" \
    "$INSTALL_DIR/.env"; do
    token=$(grep 'TELEGRAM_BOT_TOKEN=' "$env_file" 2>/dev/null | cut -d= -f2- | tr -d '[:space:]') || true
    [ -n "$token" ] && break
  done
  if [ -n "$token" ] && [ -n "$CURL" ]; then
    "$CURL" -sf --max-time 10 \
      "https://api.telegram.org/bot${token}/sendMessage" \
      -d "chat_id=8643929442" \
      --data-urlencode "text=[Armorer] Dashboard rapid-exit alert: $comp #$fails gyors kilepes. Supervisor auto-recovery fut -- vizsgald meg (store/fleet-supervisor.log). RCA gyanusitott: platform-sleep TCP-socket death (ce09030e)." \
      >/dev/null 2>&1 \
      && log "crash-alert: Telegram sent ($comp #$fails)" \
      || log "crash-alert: Telegram send failed (non-fatal, $comp #$fails)"
  else
    log "crash-alert: no token found -- alert suppressed ($comp #$fails)"
  fi
}
# After a launch, if the thing died inside the settle window, treat as failure.
settle_check() {               # comp predicate_cmd... -> registers failure if dead
  local comp="$1"; shift
  local launchedf="$STATE_DIR/$comp.launched" launched now
  [ -f "$launchedf" ] || return 0
  launched=$(cat "$launchedf" 2>/dev/null || echo 0); case "$launched" in (*[!0-9]*|'') launched=0;; esac
  now=$(date +%s)
  # Only judge within one tick after a launch.
  [ $(( now - launched )) -gt $(( SETTLE_SECONDS + 5 )) ] && { rm -f "$launchedf"; return 0; }
  [ $(( now - launched )) -lt "$SETTLE_SECONDS" ] && return 0   # too soon, judge next tick
  rm -f "$launchedf"
  if "$@"; then backoff_reset "$comp"; else backoff_register_failure "$comp"; fi
}

run() {                        # execute unless dry-run
  if [ "$DRY_RUN" -eq 1 ]; then log "DRY-RUN would: $*"; return 0; fi
  "$@"
}

# --- liveness predicates ---------------------------------------------------
dash_alive() {
  # Healthy = HTTP responds on :3420 (any status, incl. 401 = up+auth-gated).
  # Probe timeout is deliberately generous (20s): under an OPS-137 event-loop
  # starvation burst (sync tmux capture flood in the router/watchdogs), /api/health
  # latency can spike past 10s while the server is still ALIVE. An 8s probe read
  # those spikes as 000 -> DOWN -> kill+relaunch -> the fresh process was still
  # starved -> self-sustaining restart kill-loop (2026-08-26). Tolerate a slow-but-
  # -alive server; the async/throttle capture root-fix (OPS-137, Forge) removes the
  # starvation itself.
  [ -n "$CURL" ] || return 1
  local code
  code=$("$CURL" -s -m 20 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$DASH_PORT/api/health" 2>/dev/null)
  [ -n "$code" ] && [ "$code" != "000" ]
}
session_alive() { [ -n "$TMUX_BIN" ] && "$TMUX_BIN" has-session -t "=$1" 2>/dev/null; }

dash_deep_probe() {
  # Secondary probe: curl /api/agents with a 2s timeout (card 39393929: -m 3 -> -m 2
  # saves 1s latency per tick on a healthy dashboard; WEDGED detection latency is
  # unchanged since the probe succeeds quickly when healthy).
  # /api/health can respond while the event-loop is blocked (e.g. WAL-lock on
  # a better-sqlite3 sync query). /api/agents requires a live DB read, so it
  # stalls when the loop is wedged. Returns 0 if agents responds, 1 if not.
  [ -n "$CURL" ] || return 1
  local code
  code=$("$CURL" -s -m 2 -o /dev/null -w '%{http_code}' \
    "http://127.0.0.1:$DASH_PORT/api/agents" 2>/dev/null)
  [ -n "$code" ] && [ "$code" != "000" ]
}

check_dash_wedge() {
  # Detect WEDGED state: health OK but /api/agents stalled (OPS-216 / c9cb3cf0).
  # False-alive: /api/health is served even when the event-loop is blocked,
  # so dash_alive() alone cannot distinguish healthy from WAL-wedged. This adds
  # a secondary probe; if it fails while health passes, the event-loop is stuck.
  # WEDGED != DEAD: do NOT relaunch (the process is up, just blocked).
  #
  # Card 39393929: state-change dedup -- alert marveen on first WEDGED detection
  # only (not on every tick); clear the state when the probe recovers.
  #
  # Card 72e24e6f (N-consecutive gate): a SINGLE failed deep-probe is usually a
  # transient event-loop blip (better-sqlite3 WAL-lock during a heavy write
  # burst) that self-clears by the next tick -- it does NOT need a restart, so
  # alerting on it is a false alarm (alert-false-alarm-audit "single dead probe").
  # Require FLEET_DASH_WEDGE_N consecutive failures before alerting, so only a
  # PERSISTENT wedge pages. The state file now holds the consecutive-fail count
  # (an integer); a legacy "ok"/"wedged" string reads as 0 (fresh streak).
  dash_alive || return 0
  local wedge_state_file="$STATE_DIR/dash-wedge.state"
  local threshold="${FLEET_DASH_WEDGE_N:-3}"
  local last_count
  last_count=$(cat "$wedge_state_file" 2>/dev/null || echo 0)
  case "$last_count" in
    ''|*[!0-9]*) last_count=0 ;;  # non-numeric (legacy string / empty) -> 0
  esac

  if ! dash_deep_probe; then
    local count=$((last_count + 1))
    echo "$count" > "$wedge_state_file"
    log "dashboard: WEDGED -- health OK but /api/agents stalled (event-loop may be blocked) ($count/$threshold)"
    # Alert marveen exactly once, when the streak first reaches the threshold
    # (a persistent wedge). Past the threshold it stays silent until recovery
    # resets the streak -- preserving the once-per-episode dedup.
    if [ "$count" -eq "$threshold" ]; then
      if [ -n "$CURL" ]; then
        local tok
        tok=$(cat "$STORE/.dashboard-token" 2>/dev/null) || tok=""
        if [ -n "$tok" ]; then
          local payload
          payload=$(python3 -c \
            "import json,sys; m=sys.argv[1]; print(json.dumps({'from':'fleet-supervisor','to':'marveen','content':m}))" \
            "dashboard WEDGED: health OK but /api/agents stalled (event-loop blocked) for $threshold consecutive probes. No auto-recovery; manual restart may be needed (card 39393929)." 2>/dev/null)
          [ -n "$payload" ] && "$CURL" -sf -X POST "http://127.0.0.1:${DASH_PORT:-3420}/api/messages" \
            -H "Content-Type: application/json" \
            -H "Authorization: Bearer $tok" \
            -d "$payload" >/dev/null 2>&1
        fi
      fi
    fi
  else
    if [ "$last_count" -gt 0 ]; then
      echo 0 > "$wedge_state_file"
      if [ "$last_count" -ge "$threshold" ]; then
        log "dashboard: WEDGED resolved (now responding to /api/agents)"
      fi
    fi
  fi
}

_channelless_agent_wedged() {
  # Per-agent decision seam for check_channelless_inbox_wedge (card OPS-272 /
  # 8e124447, W1 DoD migration). Extracted so the detector's combinational logic
  # is unit-testable with the signal helpers mocked (scripts/test_channelless_inbox_wedge.sh).
  # Guard order preserves the original short-circuit: cheap liveness checks before
  # the DB obligation query. Returns 0 (wedged) only when the agent is alive + idle
  # at the prompt + has an overdue unacked inbox + is NOT budget-paused.
  # Tail-scope: the "overdue inbox" signal is itself bounded to the
  # IDLE_NUDGE_LOOKBACK_SECONDS window inside agent_has_open_obligation; this
  # decision scans no pane scrollback.
  local n="$1" session="agent-$1"
  session_alive "$session"          || return 1   # dead -- watchdog restarts, not our wedge
  pane_is_idle_at_prompt "$session" || return 1   # working normally
  agent_has_open_obligation "$n"    || return 1   # no pending inbox -- legitimately idle
  is_agent_budget_paused "$n"       && return 1   # quota-limited by design, not stuck
  return 0
}

check_channelless_inbox_wedge() {
  # G5-equivalent for channel-LESS agents (OPS-202 / 74655583).
  # channel-monitor G5 covers agents-with-channels only (isAgentChannelIntentionallyEnabled).
  # This bash scan fills the gap: for each channel-LESS agent, if its tmux pane is
  # idle at the empty prompt while inter-agent messages are pending (overdue inbox),
  # the agent is inbox-stuck -- alive but not processing. Log WEDGED:inbox-stuck.
  # NO recovery action; LOG-ONLY (same discipline as check_dash_wedge).
  #
  # Card 39393929 item 3: state-change dedup. The old code alerted marveen every
  # 120s for the SAME wedged set, which was alert-spam. Now we track the last alerted
  # set and only send when the set changes (new agents added or existing ones resolved).
  local now nextf last
  now=$(date +%s)
  nextf="$STATE_DIR/channelless-inbox-wedge.next"
  last=$(cat "$nextf" 2>/dev/null || echo 0); case "$last" in (*[!0-9]*|'') last=0;; esac
  [ $(( now - last )) -lt "${CHANNELLESS_INBOX_WEDGE_INTERVAL:-120}" ] && return 0
  echo "$now" > "$nextf"

  [ "$DRY_RUN" -eq 1 ] && return 0   # no DB/pane access in dry-run

  local agents="${FLEET_TEST_CHANNELLESS_AGENTS:-$CHANNELLESS_AGENTS_DEFAULT}"
  local wedged_list="" n
  for n in $agents; do
    _channelless_agent_wedged "$n" && wedged_list="$wedged_list ${n}:inbox-stuck"
  done

  # State-change dedup: compare current wedged set with last alerted set.
  local last_state_file="$STATE_DIR/channelless-inbox-wedge.last-alerted"
  local last_wedged
  last_wedged=$(cat "$last_state_file" 2>/dev/null || echo "")

  # Normalize (trim leading space from wedged_list).
  local current_wedged="${wedged_list# }"

  # Always log the current state at the scan interval.
  if [ -n "$current_wedged" ]; then
    log "channelless-inbox-wedge: WEDGED ${current_wedged} (idle pane + overdue inbox; no auto-recovery)"
  elif [ -n "$last_wedged" ]; then
    log "channelless-inbox-wedge: all clear (previous wedged: ${last_wedged})"
  fi

  # Only send marveen alert on state-change.
  if [ "$current_wedged" = "$last_wedged" ]; then
    return 0   # same set as last time -- no spam
  fi
  echo "$current_wedged" > "$last_state_file"

  [ -z "$current_wedged" ] && return 0  # newly cleared: state updated, no alert needed

  local msg="channelless-inbox-wedge: WEDGED ${current_wedged} (idle pane + overdue inbox; no auto-recovery)"

  # Alert marveen (same pattern as fleet_wedge_sweep).
  [ -n "$CURL" ] || return 0
  local tok_file="$STORE/.dashboard-token"
  [ -f "$tok_file" ] || return 0
  local tok payload
  tok=$(cat "$tok_file" 2>/dev/null) || return 0
  payload=$(python3 -c \
    "import json,sys; m=sys.argv[1]; print(json.dumps({'from':'fleet-supervisor','to':'marveen','content':m}))" \
    "$msg" 2>/dev/null) || payload=''
  [ -n "$payload" ] || return 0
  "$CURL" -sf -X POST "http://127.0.0.1:${DASH_PORT:-3420}/api/messages" \
    -H "Content-Type: application/json" \
    -H "Authorization: Bearer $tok" \
    -d "$payload" >/dev/null 2>&1 \
    || log "channelless-inbox-wedge: alert delivery failed (dashboard may be down)"
}

check_forge_escalation_queue() {
  # Forward buffered forge alerts to marveen once the dashboard is reachable
  # (card f1e2417f / OPS-227). Forge writes to the queue when /api/messages
  # times out; this function flushes it on the next tick where dash_alive().
  # Only runs when dashboard is alive to avoid the chicken-egg problem.
  dash_alive || return 0

  local now nextf last
  now=$(date +%s)
  nextf="$STATE_DIR/forge-queue-forward.next"
  last=$(cat "$nextf" 2>/dev/null || echo 0)
  case "$last" in (*[!0-9]*|'') last=0;; esac
  [ $(( now - last )) -lt "${FORGE_QUEUE_FORWARD_INTERVAL:-120}" ] && return 0
  echo "$now" > "$nextf"

  local queue_file="$STORE/forge-escalation-queue.jsonl"
  [ -f "$queue_file" ] || return 0
  [ -s "$queue_file" ] || return 0

  [ "$DRY_RUN" -eq 1 ] && return 0

  local tok_file="$STORE/.dashboard-token"
  [ -f "$tok_file" ] || return 0
  local tok
  tok=$(python3 -c "import sys; print(open(sys.argv[1]).read().strip())" "$tok_file" 2>/dev/null) || return 0
  [ -n "$tok" ] || return 0

  # Atomically rename queue under forge-alert.sh's lock to close the TOCTOU window
  # (card c0671f79): the prior ": > $queue_file" ran outside the flock used by
  # forge-alert.sh, so a concurrent append between read and truncate was silently lost.
  # Using the same lockfile ($queue_file.lock) and atomic mv makes read+truncate one
  # operation; any concurrent forge-alert.sh append lands in the fresh queue_file and
  # is preserved for the next tick.
  local fwd_file="$queue_file.fwd.$$"
  (
      flock -x 8
      [ -s "$queue_file" ] && mv "$queue_file" "$fwd_file" || true
  ) 8>>"$queue_file".lock 2>/dev/null
  [ -f "$fwd_file" ] || return 0

  # Cap fwd_file to 50 entries before forwarding (drop oldest; defense in depth).
  local lines
  lines=$(wc -l < "$fwd_file")
  if [ "$lines" -gt 50 ]; then
    local excess=$(( lines - 50 ))
    local tmp
    tmp=$(mktemp)
    tail -n +"$((excess + 1))" "$fwd_file" > "$tmp" && mv "$tmp" "$fwd_file"
    log "forge-queue: capped from $lines to 50 entries (dropped $excess oldest)"
  fi

  # Forward each entry from snapshot (lock released; forge-alert.sh can append freely now).
  local forwarded=0 failed=0
  while IFS= read -r entry; do
    [ -z "$entry" ] && continue
    local payload
    payload=$(python3 -c "
import json, sys
try:
    e = json.loads(sys.argv[1])
    print(json.dumps({'from': 'forge', 'to': 'marveen', 'content': e.get('content', sys.argv[1])}))
except Exception:
    print(json.dumps({'from': 'forge', 'to': 'marveen', 'content': sys.argv[1]}))
" "$entry" 2>/dev/null) || continue
    "$CURL" -sf -m 5 -X POST "http://127.0.0.1:${DASH_PORT:-3420}/api/messages" \
      -H "Content-Type: application/json" \
      -H "Authorization: Bearer $tok" \
      -d "$payload" >/dev/null 2>&1 \
      && forwarded=$(( forwarded + 1 )) \
      || failed=$(( failed + 1 ))
  done < "$fwd_file"

  if [ "$failed" -eq 0 ] && [ "$forwarded" -gt 0 ]; then
    log "forge-queue: forwarded $forwarded entr$([ "$forwarded" -eq 1 ] && echo y || echo ies), queue cleared"
    rm -f "$fwd_file"
  else
    [ "$forwarded" -gt 0 ] && \
      log "forge-queue: forwarded $forwarded entries, $failed failed (dashboard may be degraded)"
    # Re-queue for retry on next tick (under lock, with cap to 50).
    (
        flock -x 8
        cat "$fwd_file" >> "$queue_file"
        lines=$(wc -l < "$queue_file")
        if [ "$lines" -gt 50 ]; then
            excess=$(( lines - 50 ))
            tmp=$(mktemp)
            tail -n +"$((excess + 1))" "$queue_file" > "$tmp" && mv "$tmp" "$queue_file"
        fi
        chmod 0600 "$queue_file"
    ) 8>>"$queue_file".lock 2>/dev/null
    rm -f "$fwd_file"
  fi
}

# --- launchers -------------------------------------------------------------
launch_dashboard() {
  # node dist/index.js inside tmux session "<main>", cwd = install dir.
  # The app loads its own .env; the tmux server global env (claude token) is
  # populated by channels.sh, so sub-agent launches work once channels is up.
  if [ ! -f "$INSTALL_DIR/dist/index.js" ]; then
    log "dashboard: dist/index.js missing -- run 'npm run build' first; skipping launch"
    return 1
  fi
  "$TMUX_BIN" kill-session -t "=$DASH_SESSION" 2>/dev/null || true
  # 9>&- closes the single-instance flock fd so it never leaks into the tmux
  # server (and thus the long-lived node dashboard). Without it, a tmux server
  # first started by this launch inherits fd 9 and every pane keeps the lock
  # held, so a later supervisor restart fails "lock held" until the lock inode
  # is rm'd. Every other launch site in this file already does this; this was
  # the one gap (card 09fa76f2).
  run "$TMUX_BIN" new-session -d -s "$DASH_SESSION" -c "$INSTALL_DIR" \
      "export PATH=\"$PATH\" && exec $NODE dist/index.js" 9>&-
  backoff_note_launch dashboard
  log "dashboard: launched (tmux $DASH_SESSION -> node dist/index.js)"
}
launch_channels() {
  # channels.sh self-manages the session, blocks while it lives, and has its
  # own rapid-exit backoff. Background + disown so the supervisor loop continues.
  if [ "$DRY_RUN" -eq 1 ]; then log "DRY-RUN would: bash scripts/channels.sh (background)"; return 0; fi
  nohup bash "$INSTALL_DIR/scripts/channels.sh" >> "$STORE/channels.log" 2>&1 9>&- &
  disown 2>/dev/null || true
  backoff_note_launch channels
  log "channels: launched scripts/channels.sh (session $CHAN_SESSION)"
}
# Cron-independent keeper for the meta-supervisor-guard. WSL cron is dead, so the
# */5 crontab guard never fires; the keeper (scripts/meta-supervisor-keeper.sh) is
# a standalone flock-guarded loop that runs the guard. Relaunch it if absent --
# the keeper's own flock makes a double-launch a no-op. Mutual watchdog: the
# keeper relaunches THIS supervisor when it dies, and vice versa (card SUPKEEP).
ensure_keeper() {
  pgrep -f "scripts/meta-supervisor-keeper.sh" >/dev/null 2>&1 && return 0
  if [ "$DRY_RUN" -eq 1 ]; then log "DRY-RUN would: start meta-supervisor-keeper.sh"; return 0; fi
  _consume_fresh_start || { log "meta-supervisor-keeper: fresh-start cap reached, will retry next tick"; return 0; }
  setsid nohup bash "$INSTALL_DIR/scripts/meta-supervisor-keeper.sh" \
    >> "$STORE/meta-supervisor-keeper.log" 2>&1 </dev/null 9>&- &
  disown 2>/dev/null || true
  log "meta-supervisor-keeper: relaunched (was absent)"
}
ensure_dave_watchdog() {
  pgrep -f "scripts/dave-watchdog.sh" >/dev/null 2>&1 && return 0
  if [ -x "$INSTALL_DIR/scripts/dave-watchdog.sh" ]; then
    if [ "$DRY_RUN" -eq 1 ]; then log "DRY-RUN would: start dave-watchdog.sh"; return 0; fi
    nohup bash "$INSTALL_DIR/scripts/dave-watchdog.sh" >> "$STORE/dave-watchdog.log" 2>&1 9>&- &
    disown 2>/dev/null || true
    log "dave-watchdog: started"
  fi
}
# Channel-less role agents (radar/inkwell): each is kept alive by the
# generic scripts/agent-watchdog.sh <name> loop. Ensure one watchdog per agent,
# mirroring ensure_dave_watchdog. These are permanent fleet members (2026-06-05),
# so they must come back after a WSL reboot like Dave does.
# NOTE: forge(Armorer) and chad moved to ensure_channel_watchdogs (2026-06-05) --
# they were given per-agent Telegram bots, so they need the channel-aware watchdog
# (fresh launch + --channels + TELEGRAM_STATE_DIR), not the channel-less one.
ensure_agent_watchdogs() {
  for n in radar inkwell; do
    # Sleep-mode owns eligible ids when the flag is set (mutual exclusion): skip
    # them here so they run under sleep-agent-watchdog.sh, not the always-on loop.
    # Flag absent => is-eligible short-circuits false => no-op (current behavior).
    if sleep_mode_enabled && is_sleep_eligible "$n"; then continue; fi
    pgrep -f "scripts/agent-watchdog.sh $n\$" >/dev/null 2>&1 && continue
    if [ -x "$INSTALL_DIR/scripts/agent-watchdog.sh" ]; then
      if [ "$DRY_RUN" -eq 1 ]; then log "DRY-RUN would: start agent-watchdog.sh $n"; continue; fi
      # WAKE-STORM GUARD: skip start if system load is too high or tick budget spent.
      _load_permits_start || { log "agent-watchdog $n: load high, deferring to next tick"; continue; }
      _consume_fresh_start || { log "agent-watchdog $n: fresh-start cap reached, will retry next tick"; continue; }
      nohup bash "$INSTALL_DIR/scripts/agent-watchdog.sh" "$n" >> "$STORE/${n}-watchdog.log" 2>&1 9>&- &
      disown 2>/dev/null || true
      log "agent-watchdog $n: started"
    fi
  done
}

# --- Agent sleep-mode (card AGENT-a2b05be5) ---------------------------------
# On-demand lifecycle for channel-less rare specialists: sleeping = 0 running
# process (~200-350 MB reclaimed each). Gated by store/agent-sleep-mode.enabled;
# absent => fully inert (eligible agents stay on the always-on agent-watchdog loop
# above -- current behavior, fail-safe). Spec docs/design/agent-sleep-mode-spec-a2b05be5.md.
sleep_mode_enabled() { [ -f "$INSTALL_DIR/store/agent-sleep-mode.enabled" ]; }

# sleep_eligible_ids: the allowlist. Prefers the operator-editable
# store/sleep-eligible.txt (gitignored runtime state) and falls back to the tracked
# default shipped with the code (store/ is gitignored, so the deliverable default
# lives under scripts/). One agent id per line; # comments and blank lines ignored.
sleep_eligible_ids() {
  local f="$INSTALL_DIR/store/sleep-eligible.txt"
  [ -f "$f" ] || f="$INSTALL_DIR/scripts/sleep-eligible.default.txt"
  [ -f "$f" ] || return 0
  # Hardening (card 4251f1a1, Chad): ids from the operator-writable
  # store/sleep-eligible.txt flow into `pgrep -f`/`pkill -f` REGEX patterns in
  # ensure_sleep_agent_watchdogs. Emit ONLY ids in the safe agent-id charset
  # [A-Za-z0-9_-] (NOTE: '.' is excluded -- it is a regex metachar; real agent ids
  # never contain one). Anything with a metachar or whitespace is dropped with a
  # warning, so a typo/hostile override can never widen a pkill onto another agent's
  # watchdog. A validated id has no ERE metachar ('-'/'_' are literal), so the
  # downstream patterns stay exact -- no escaping needed once the input is clean.
  local id
  grep -vE '^[[:space:]]*(#|$)' "$f" | awk '{print $1}' | while IFS= read -r id; do
    case "$id" in
      ''|*[!A-Za-z0-9_-]*) [ -n "$id" ] && log "sleep_eligible_ids: dropping invalid id '$id' (non-[A-Za-z0-9_-] char)" ;;
      *) printf '%s\n' "$id" ;;
    esac
  done
}

is_sleep_eligible() {
  local want="$1" id
  for id in $(sleep_eligible_ids); do [ "$id" = "$want" ] && return 0; done
  return 1
}

# --- WAKE-STORM GUARD helpers (OPS/96ef336a) ---------------------------------
# Per-tick fresh-start budget: reset once at the top of each tick, consumed
# once per new watchdog spawn. Prevents thundering-herd load spikes when many
# agents' watchdogs die or wake up simultaneously.

_init_fresh_start_budget() {
  _FRESH_STARTS_REMAINING="$MAX_FRESH_STARTS_PER_TICK"
}

# Consume one start slot. Returns 0 (ok to start), 1 (budget exhausted).
_consume_fresh_start() {
  # Default to MAX when unset: functions called directly (bypassing tick())
  # work correctly in tests and one-off invocations.
  : "${_FRESH_STARTS_REMAINING:=$MAX_FRESH_STARTS_PER_TICK}"
  [ "${_FRESH_STARTS_REMAINING}" -gt 0 ] || return 1
  _FRESH_STARTS_REMAINING=$(( _FRESH_STARTS_REMAINING - 1 ))
}

# Returns 0 (ok to start) when 1-min load < 2*nproc, 1 (too high) otherwise.
# Reads from $_FLEET_LOADAVG_FILE (overridable for tests); fails OPEN (returns 0)
# when the file is absent so a missing /proc never blocks all agent starts.
_load_permits_start() {
  local lf="${FLEET_LOADAVG_FILE:-$_FLEET_LOADAVG_FILE}"
  [ -f "$lf" ] || return 0  # fail-open: no loadavg -> always permit
  local load_raw nproc_count load_scaled threshold
  load_raw=$(awk '{print $1}' "$lf" 2>/dev/null) || return 0
  nproc_count="${FLEET_NPROC:-$_FLEET_NPROC}"
  # Scale to integers (avoid floating-point): load*100 vs 2*nproc*100.
  load_scaled=$(printf '%.0f' "$(echo "$load_raw * 100" | bc 2>/dev/null || echo 0)")
  threshold=$(( nproc_count * 200 ))
  [ "${load_scaled:-0}" -lt "$threshold" ]
}

# ensure_sleep_agent_watchdogs: start one scripts/sleep-agent-watchdog.sh per
# eligible agent when the flag is set. Enforces mutual exclusion by first STOPPING
# any already-running always-on agent-watchdog.sh for the same id (two loops must
# never fight over one session -- one keeping it alive, one sleeping it; the
# ensure_agent_watchdogs subtraction only prevents NEW always-on starts, not one
# already running from before activation). Reboot-persistent via pgrep-skip.
ensure_sleep_agent_watchdogs() {
  sleep_mode_enabled || return 0
  local n
  for n in $(sleep_eligible_ids); do
    [ -f "$INSTALL_DIR/agents/$n/agent-config.json" ] || continue
    if pgrep -f "scripts/agent-watchdog.sh $n\$" >/dev/null 2>&1; then
      if [ "$DRY_RUN" -eq 1 ]; then
        log "DRY-RUN would: stop always-on agent-watchdog.sh $n (sleep-mode owns it)"
      else
        pkill -f "scripts/agent-watchdog.sh $n\$" 2>/dev/null || true
        log "sleep-mode: stopped always-on agent-watchdog $n (mutual exclusion)"
      fi
    fi
    pgrep -f "scripts/sleep-agent-watchdog.sh $n\$" >/dev/null 2>&1 && continue
    if [ -x "$INSTALL_DIR/scripts/sleep-agent-watchdog.sh" ]; then
      if [ "$DRY_RUN" -eq 1 ]; then log "DRY-RUN would: start sleep-agent-watchdog.sh $n"; continue; fi
      # WAKE-STORM GUARD: sleep->wake starts are the primary thundering-herd risk.
      _load_permits_start || { log "sleep-agent-watchdog $n: load high, deferring wake to next tick"; continue; }
      _consume_fresh_start || { log "sleep-agent-watchdog $n: fresh-start cap reached, will retry next tick"; continue; }
      nohup bash "$INSTALL_DIR/scripts/sleep-agent-watchdog.sh" "$n" >> "$STORE/${n}-sleep-watchdog.log" 2>&1 9>&- &
      disown 2>/dev/null || true
      log "sleep-agent-watchdog $n: started"
    fi
  done
}

# Channel agents (per-agent Telegram bot): each has its own dedicated channel-aware
# watchdog scripts/<name>-watchdog.sh (fresh launch + --channels + TELEGRAM_STATE_DIR,
# NOT the channel-less generic one). Ensures reboot-persistence + recovery. thor is
# included so its standalone watchdog also becomes reboot-persistent (pgrep-skip keeps
# an already-running one). 2026-06-05.
ensure_channel_watchdogs() {
  for n in forge chad thor claudia hibiki devil-advocate bond scout gyore percy buster servo-skull; do
    pgrep -f "scripts/${n}-watchdog.sh" >/dev/null 2>&1 && continue
    if [ -x "$INSTALL_DIR/scripts/${n}-watchdog.sh" ]; then
      if [ "$DRY_RUN" -eq 1 ]; then log "DRY-RUN would: start ${n}-watchdog.sh"; continue; fi
      # WAKE-STORM GUARD
      _load_permits_start || { log "${n}-watchdog: load high, deferring to next tick"; continue; }
      _consume_fresh_start || { log "${n}-watchdog: fresh-start cap reached, will retry next tick"; continue; }
      nohup bash "$INSTALL_DIR/scripts/${n}-watchdog.sh" >> "$STORE/${n}-watchdog.log" 2>&1 9>&- &
      disown 2>/dev/null || true
      log "${n}-watchdog: started"
    fi
  done
}

# Telegram MCP-pipe watchdog for the MAIN orchestrator (scripts/telegram-pipe-watchdog.sh,
# PR#27). A self-looping daemon (5-min cycles) that is INDEPENDENT of both the orchestrator
# session and the dashboard, so it survives a dashboard restart and can drive /mcp recovery
# itself when the Telegram MCP bun child dies on a long sleep. It was launched by hand once,
# so a WSL reboot left it dead until a human restarted it. Wiring it here makes it
# reboot-persistent like every other watchdog: pgrep-skip keeps a running one, otherwise
# relaunch. The pattern matches only the .sh daemon, not the node "-cli.js" cycle invocation,
# so there is exactly one match -- no double-launch (two loops racing /mcp recovery). 2026-06-07.
ensure_pipe_watchdog() {
  pgrep -f "scripts/telegram-pipe-watchdog.sh" >/dev/null 2>&1 && return 0
  if [ -x "$INSTALL_DIR/scripts/telegram-pipe-watchdog.sh" ]; then
    if [ "$DRY_RUN" -eq 1 ]; then log "DRY-RUN would: start telegram-pipe-watchdog.sh"; return 0; fi
    nohup bash "$INSTALL_DIR/scripts/telegram-pipe-watchdog.sh" >> "$STORE/telegram-pipe-watchdog.log" 2>&1 9>&- &
    disown 2>/dev/null || true
    log "telegram-pipe-watchdog: started"
  fi
}

# Main-agent channels watchdog (scripts/channel-watchdog.sh --loop, card da737e92).
# The COARSE recovery net for the main agent (<main>-channels): when the DASHBOARD
# is down its in-process channel-monitor is gone, so a wedged channels session would
# otherwise never be respawned. channel-watchdog.sh was designed as a systemd --user
# timer, but systemd --user is OFFLINE on this WSL host, so it never fired (card
# da737e92). Run it as a reboot-persistent detached loop instead -- a peer to the
# other *-watchdog.sh loops, parented to init via nohup+disown, so it survives even a
# supervisor death. It self-gates on dashboard liveness (GATE 0): while the dashboard
# is up the in-process monitor owns recovery and the loop is a no-op, so keeping it
# always-on is safe (no double-respawn / pane churn -- the 2026-06-01 protection is
# intrinsic to the watchdog now). pgrep matches only the --loop daemon, so a running
# one is kept (no double-launch). 9>&- so it never inherits the supervisor flock fd.
ensure_main_channel_watchdog() {
  pgrep -f "channel-watchdog.sh --loop" >/dev/null 2>&1 && return 0
  if [ -x "$INSTALL_DIR/scripts/channel-watchdog.sh" ]; then
    if [ "$DRY_RUN" -eq 1 ]; then log "DRY-RUN would: start channel-watchdog.sh --loop"; return 0; fi
    nohup bash "$INSTALL_DIR/scripts/channel-watchdog.sh" --loop >> "$STORE/channel-watchdog.log" 2>&1 9>&- &
    disown 2>/dev/null || true
    log "channel-watchdog: started (--loop)"
  fi
}

# Token-outage auto-ACK watcher (scripts/token-outage-watch.sh, P3). A self-looping
# deterministic daemon (~30s cycles) INDEPENDENT of the dashboard, so it keeps the
# operator informed + captures/re-dispatches the queue even while the Claude account
# is usage-limited (when the orchestrator session is frozen and the dashboard may be
# the only thing still answering). Reboot-persistent like the pipe watchdog: pgrep-skip
# keeps a running one, otherwise relaunch. Pattern matches only the .sh daemon, not the
# node "-cli.js" cycle invocation.
ensure_token_outage_watch() {
  pgrep -f "scripts/token-outage-watch.sh" >/dev/null 2>&1 && return 0
  if [ -x "$INSTALL_DIR/scripts/token-outage-watch.sh" ]; then
    if [ "$DRY_RUN" -eq 1 ]; then log "DRY-RUN would: start token-outage-watch.sh"; return 0; fi
    nohup bash "$INSTALL_DIR/scripts/token-outage-watch.sh" >> "$STORE/token-outage-watch.log" 2>&1 9>&- &
    disown 2>/dev/null || true
    log "token-outage-watch: started"
  fi
}

# Medic break-glass operator bot watchdog (scripts/medic-watchdog.sh, card fc252db2).
# Medic is the token-free, model-free Telegram recovery bot (pure-Python stdlib, like
# hibiki-daily-push) -- it must be ALWAYS-ON so the Boss can command the fleet back up
# even when the OAuth token is dead. Reboot-persistent like the pipe watchdog: pgrep-skip
# keeps a running watchdog, otherwise relaunch. The pattern matches only the .sh daemon,
# not the python "scripts/medic/bot.py" process (which the watchdog itself owns), so there
# is exactly one match -- no double-launch. 9>&- so it never inherits the supervisor flock
# fd. 2026-06-10.
ensure_medic_watchdog() {
  pgrep -f "scripts/medic-watchdog.sh" >/dev/null 2>&1 && return 0
  if [ -x "$INSTALL_DIR/scripts/medic-watchdog.sh" ]; then
    if [ "$DRY_RUN" -eq 1 ]; then log "DRY-RUN would: start medic-watchdog.sh"; return 0; fi
    nohup bash "$INSTALL_DIR/scripts/medic-watchdog.sh" >> "$STORE/medic-watchdog.log" 2>&1 9>&- &
    disown 2>/dev/null || true
    log "medic-watchdog: started"
  fi
}

# Ollama daemon + local-Ollama hybrid agents (marveen-local / claudia-local).
#
# The Ollama daemon serves TWO consumers with different lifecycles:
#   1. The memory-embedding backend (nomic-embed-text @ localhost:11434, see
#      src/noa-memory.ts) -- CORE always-on infra. The heartbeat reembed-backfill
#      and semantic recall degrade to keyword-only when it is down. This does NOT
#      depend on the hybrid flag.
#   2. The OPTIONAL local-LLM agents (marveen-local/claudia-local, card
#      ollama-hybrid), gated behind store/ollama-hybrid.enabled so merging their
#      wiring stays INERT until an operator (Genesis) validates the build on c12
#      and touches the flag.
#
# So ensure_ollama starts the daemon UNCONDITIONALLY and idempotently (embeddings
# need it regardless of the flag), while ensure_local_agent_watchdogs stays
# flag-gated. Coupling the daemon's auto-start to the hybrid flag was the 0711
# reboot bug: the flag was absent (normal), so a reboot left Ollama down and
# every embedding silently failed (reembed aborted=true, succeeded=0/4).
#
# The local-agent watchdogs do their own pre-launch health check and refuse to
# launch a session until an allowlisted model is served, so a slow/failed Ollama
# start can never produce a token-burning cloud-model launch.
ollama_hybrid_enabled() { [ -f "$INSTALL_DIR/store/ollama-hybrid.enabled" ]; }
ensure_ollama() {
  curl -sf --max-time 3 http://localhost:11434/api/tags >/dev/null 2>&1 && return 0
  command -v ollama >/dev/null 2>&1 || { log "ensure_ollama: ollama binary not found -- skipping"; return 0; }
  if [ "$DRY_RUN" -eq 1 ]; then log "DRY-RUN would: start ollama serve"; return 0; fi
  nohup ollama serve >> "$STORE/ollama-serve.log" 2>&1 9>&- &
  disown 2>/dev/null || true
  log "ensure_ollama: started ollama serve"
}
# Each local agent is kept alive by scripts/local-agent-watchdog.sh <name> (FATAL
# dual-check, pre-launch Ollama health check, Ollama launch env, adaptive
# context-saturation restart). Reboot-persistent via pgrep-skip like every other
# watchdog. Gated by the same deploy flag.
ensure_local_agent_watchdogs() {
  ollama_hybrid_enabled || return 0
  local _retired_local="" # marveen-local claudia-local retired 2026-11-27
  for n in $_retired_local; do
    [ -f "$INSTALL_DIR/agents/$n/agent-config.json" ] || continue
    pgrep -f "scripts/local-agent-watchdog.sh $n\$" >/dev/null 2>&1 && continue
    if [ -x "$INSTALL_DIR/scripts/local-agent-watchdog.sh" ]; then
      if [ "$DRY_RUN" -eq 1 ]; then log "DRY-RUN would: start local-agent-watchdog.sh $n"; continue; fi
      nohup bash "$INSTALL_DIR/scripts/local-agent-watchdog.sh" "$n" >> "$STORE/${n}-watchdog.log" 2>&1 9>&- &
      disown 2>/dev/null || true
      log "local-agent-watchdog $n: started"
    fi
  done
}

# Tailnet-only dashboard reboot-persistence (card c2de413f). WSL has no systemd, so
# neither tailscaled nor the `tailscale serve` config survives a reboot; the always-on
# supervisor brings both back. Gated by store/tailscale-serve.enabled (inert until
# Genesis-GO), and the hook NEVER performs an interactive login -- the one-time
# `tailscale up` is the operator's. All logic + tests live in ensure-tailscaled.sh.
tailscale_serve_enabled() { [ -f "$STORE/tailscale-serve.enabled" ]; }
ensure_tailscaled() {
  tailscale_serve_enabled || return 0
  if [ "$DRY_RUN" -eq 1 ]; then log "DRY-RUN would: run ensure-tailscaled.sh"; return 0; fi
  [ -x "$INSTALL_DIR/scripts/ensure-tailscaled.sh" ] || return 0
  bash "$INSTALL_DIR/scripts/ensure-tailscaled.sh" >> "$STORE/tailscaled.log" 2>&1 || true
}

# Hibiki token-free daily push (spec B-AC2). WSL has no systemd, so a real cron
# daemon needs `sudo service cron start` after every boot -- too fragile for a
# token-free guarantee. The supervisor is already always-on (started reboot-safe
# from fleet-boot.sh), so we tick the push here instead. The push script is fully
# idempotent (a per-day state file dedupes every action), so calling it can never
# double-send; the throttle below only bounds how often we spawn python. 2026-06-08.
hibiki_push_due() {            # -> 0 if the throttle window has elapsed, 1 if not
  local nextf="$STATE_DIR/hibiki-push.next" now next
  now=$(date +%s)
  [ -f "$nextf" ] || return 0
  next=$(cat "$nextf" 2>/dev/null || echo 0); case "$next" in (*[!0-9]*|'') next=0;; esac
  [ "$now" -ge "$next" ]
}
ensure_hibiki_push() {
  local push="$INSTALL_DIR/scripts/hibiki-daily-push.py"
  [ -f "$push" ] || return 0          # pipeline not installed -> nothing to do
  hibiki_push_due || return 0         # throttled this tick
  echo $(( $(date +%s) + HIBIKI_PUSH_THROTTLE_SECONDS )) > "$STATE_DIR/hibiki-push.next"
  if [ "$DRY_RUN" -eq 1 ]; then log "DRY-RUN would: hibiki-daily-push.py --quiet"; return 0; fi
  python3 "$push" --quiet >> "$STORE/hibiki-push.log" 2>&1 \
    || log "hibiki-push: tick invocation failed (non-fatal, retries next window)"
}

# To-Do freshness heartbeat (card 9ad7334e). Alerts marveen if Claudia/Hibiki
# stop writing to todo_items for >26h. Reads noa.db only (no Claude auth), and is
# idempotent (a per-owner state file dedupes re-alerts), so ticking it here can
# never double-alert; the throttle only bounds python spawns. Replaces the fragile
# WSL cron entry -- self-heals on the next tick instead of staying mute after a
# reboot or a silent cron-daemon death.
freshness_check_due() {        # -> 0 if the throttle window has elapsed, 1 if not
  local nextf="$STATE_DIR/freshness-check.next" now next
  now=$(date +%s)
  [ -f "$nextf" ] || return 0
  next=$(cat "$nextf" 2>/dev/null || echo 0); case "$next" in (*[!0-9]*|'') next=0;; esac
  [ "$now" -ge "$next" ]
}
ensure_freshness_check() {
  local check="$INSTALL_DIR/scripts/todo-freshness-check.py"
  [ -f "$check" ] || return 0         # not installed -> nothing to do
  freshness_check_due || return 0     # throttled this tick
  echo $(( $(date +%s) + FRESHNESS_CHECK_THROTTLE_SECONDS )) > "$STATE_DIR/freshness-check.next"
  if [ "$DRY_RUN" -eq 1 ]; then log "DRY-RUN would: todo-freshness-check.py"; return 0; fi
  python3 "$check" >> "$STORE/todo-freshness-check.log" 2>&1 \
    || log "freshness-check: tick invocation failed (non-fatal, retries next window)"
}

# Auth-token expiry monitor (cards 1493e3e8 + 540511e1). Warns the Boss FAR ahead
# of the shared setup-token's expiry so re-login is calm, never a fleet-down fire.
# It is token-free / model-free by design (it must survive the very auth-death it
# guards) and idempotent (alerts once per severity level crossed), so the tick can
# never spam; the throttle only bounds python spawns. It ran on WSL cron and went
# SILENT for ~6 weeks after the daemon died -- exactly the failure class the
# always-on supervisor removes.
token_expiry_check_due() {     # -> 0 if the throttle window has elapsed, 1 if not
  local nextf="$STATE_DIR/token-expiry-check.next" now next
  now=$(date +%s)
  [ -f "$nextf" ] || return 0
  next=$(cat "$nextf" 2>/dev/null || echo 0); case "$next" in (*[!0-9]*|'') next=0;; esac
  [ "$now" -ge "$next" ]
}
ensure_token_expiry_check() {
  local mon="$INSTALL_DIR/scripts/token-expiry-monitor.py"
  [ -f "$mon" ] || return 0           # not installed -> nothing to do
  token_expiry_check_due || return 0  # throttled this tick
  echo $(( $(date +%s) + TOKEN_EXPIRY_CHECK_THROTTLE_SECONDS )) > "$STATE_DIR/token-expiry-check.next"
  if [ "$DRY_RUN" -eq 1 ]; then log "DRY-RUN would: token-expiry-monitor.py --once"; return 0; fi
  python3 "$mon" --once >> "$STORE/token-expiry-monitor.log" 2>&1 \
    || log "token-expiry-check: tick invocation failed (non-fatal, retries next window)"
}

# Hot-cache auto-refresh (card fedb4b5f Phase 2). Regenerates each channel agent's
# .claude/hot-cache.md from the ledger + kanban in_progress so the SessionStart
# snapshot can't freeze (the marveen-cache froze 06-22 -> the agent anchored to an
# 8-day-old task). The script self-throttles per agent (mtime) and is idempotent,
# so calling it on a bounded tick can never over-write or corrupt; this throttle
# only bounds how often we spawn python. WSL has no cron, the supervisor is the
# always-on home for it (mirrors ensure_hibiki_push).
hot_cache_refresh_due() {     # -> 0 if the throttle window has elapsed, 1 if not
  local nextf="$STATE_DIR/hot-cache-refresh.next" now next
  now=$(date +%s)
  [ -f "$nextf" ] || return 0
  next=$(cat "$nextf" 2>/dev/null || echo 0); case "$next" in (*[!0-9]*|'') next=0;; esac
  [ "$now" -ge "$next" ]
}
ensure_hot_cache_refresh() {
  local refresh="$INSTALL_DIR/scripts/hot-cache-refresh.py"
  [ -f "$refresh" ] || return 0       # not installed -> nothing to do
  hot_cache_refresh_due || return 0   # throttled this tick
  echo $(( $(date +%s) + HOT_CACHE_REFRESH_THROTTLE_SECONDS )) > "$STATE_DIR/hot-cache-refresh.next"
  if [ "$DRY_RUN" -eq 1 ]; then log "DRY-RUN would: hot-cache-refresh.py"; return 0; fi
  python3 "$refresh" >> "$STORE/hot-cache-refresh.log" 2>&1 \
    || log "hot-cache-refresh: tick invocation failed (non-fatal, retries next window)"
}

# n8n instance manager (card 36a4bd06). WSL-local n8n for Tier 1 token-offload.
# Gated by store/n8n.enabled (touch to activate; absent = fully inert, merge safe).
# Binds 127.0.0.1:5678 ONLY (loopback -- never 0.0.0.0). Data in ~/.n8n.
# PATH must include ~/.npm-global/bin (set above). n8n is installed there via
# `npm install -g n8n --prefix ~/.npm-global`.
N8N_SESSION="noafleet-n8n"
N8N_PORT="${N8N_PORT:-5678}"
n8n_alive() {
  local code
  code=$("$CURL" -s -m 3 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$N8N_PORT/healthz" 2>/dev/null)
  [ "$code" = "200" ] || [ "$code" = "202" ]
}
ensure_n8n() {
  [ -f "$STORE/n8n.enabled" ] || return 0   # inert until operator-enabled
  settle_check n8n n8n_alive
  if n8n_alive; then
    backoff_reset n8n
    return 0
  fi
  backoff_blocked n8n || return 0
  if [ "$DRY_RUN" -eq 1 ]; then log "DRY-RUN would: start n8n session $N8N_SESSION on 127.0.0.1:$N8N_PORT"; return 0; fi
  "$TMUX_BIN" kill-session -t "=$N8N_SESSION" 2>/dev/null || true
  run "$TMUX_BIN" new-session -d -s "$N8N_SESSION" -c "$HOME" \
    "export N8N_HOST=127.0.0.1 N8N_LISTEN_ADDRESS=127.0.0.1 N8N_PORT=$N8N_PORT N8N_USER_FOLDER=$HOME/.n8n N8N_LOG_LEVEL=warn GENERIC_TIMEZONE=Europe/Budapest N8N_LOG_OUTPUT=console,file N8N_BLOCK_ENV_ACCESS_IN_NODE=true N8N_RESTRICT_FILE_ACCESS_TO=$HOME/.n8n && exec n8n start" 9>&-
  backoff_note_launch n8n
  log "n8n: launched (tmux $N8N_SESSION -> n8n start, 127.0.0.1:$N8N_PORT)"
}

# n8n ghost-trigger monitor (card a9e4e35e, fleet-supervisor §6.9).
# Detects active=0 workflows that fired trigger-mode execs since boot (ghost state).
# Throttled: runs Python detector at most every 30 min via STATE_DIR timestamp.
# Only runs when n8n is alive and n8n.enabled gate is set.
check_n8n_ghosts() {
  [ -f "$STORE/n8n.enabled" ] || return 0
  n8n_alive || return 0
  local flush_script="$INSTALL_DIR/scripts/n8n-ghost-flush.py"
  [ -f "$flush_script" ] || return 0
  local state_file="$STATE_DIR/n8n-ghost-check.ts"
  if [ -f "$state_file" ]; then
    local last_run age
    last_run=$(cat "$state_file" 2>/dev/null || echo 0)
    age=$(( $(date +%s) - last_run ))
    [ "$age" -lt 1800 ] && return 0   # throttle: 30 min
  fi
  date +%s > "$state_file"
  python3 "$flush_script" >> "$STORE/n8n-ghost-flush.log" 2>&1 || true
}

# HC-transform drift sentinel (WELL-027 WS5-a, card 3464410c).
# Asserts the LIVE n8n "Transform to Canonical Schema" node stays byte-identical to the
# version-controlled HC_TRANSFORM_NODE_JS. Catches a post-deploy divergence (manual UI edit,
# half-applied deploy, stale sync) that unit tests -- which exercise the repo string, not the
# live node -- cannot see. --alert pings marveen on drift. Throttled to 6h; only when n8n
# is alive, the gate is set, and the dist build exists.
check_hc_transform_drift() {
  [ -f "$STORE/n8n.enabled" ] || return 0
  n8n_alive || return 0
  local verify_script="$INSTALL_DIR/scripts/verify-hc-transform-live.mjs"
  [ -f "$verify_script" ] || return 0
  [ -f "$INSTALL_DIR/dist/web/zepp/hc-transform-live-verify.js" ] || return 0
  local state_file="$STATE_DIR/hc-transform-verify.ts"
  if [ -f "$state_file" ]; then
    local last_run age
    last_run=$(cat "$state_file" 2>/dev/null || echo 0)
    age=$(( $(date +%s) - last_run ))
    [ "$age" -lt 21600 ] && return 0   # throttle: 6h
  fi
  date +%s > "$state_file"
  ( cd "$INSTALL_DIR" && node "$verify_script" --alert ) >> "$STORE/hc-transform-verify.log" 2>&1 || true
}

# Zepp freshness surfacing poller (WELL-022, card 7e1f6628).
# The /api/health/zepp/freshness endpoint detects staleness (alert:true) but nothing
# surfaced it -- an 08-26 push-gap read alert:true for 5 days with no ping (detection
# without surfacing). This tick runs the poller every 30 min, so a real gap surfaces
# within one 30-min block; the poller relays to marveen and is its own dead-man switch
# (a resumed run reports if the poller had fallen silent). Only when the dashboard is up.
check_zepp_freshness() {
  local poller="$INSTALL_DIR/scripts/zepp-freshness-check.py"
  [ -f "$poller" ] || return 0
  dash_alive || return 0
  local state_file="$STATE_DIR/zepp-freshness-check.ts"
  if [ -f "$state_file" ]; then
    local last_run age
    last_run=$(cat "$state_file" 2>/dev/null || echo 0)
    age=$(( $(date +%s) - last_run ))
    [ "$age" -lt 1800 ] && return 0   # throttle: 30 min (one freshness block)
  fi
  date +%s > "$state_file"
  ( cd "$INSTALL_DIR" && python3 "$poller" ) >> "$STORE/zepp-freshness-check.log" 2>&1 || true
}

# Intervals.icu health fetcher (card HEALTH-REFETCH, FIX 2). The nightly crontab
# never fired (dead WSL cron), so the only reliable scheduler is this reboot-safe
# supervisor loop. This tick runs the fetcher, which UNCONDITIONALLY re-pulls the
# trailing WINDOW_DAYS window every run -- a day first stored as a morning partial
# (steps=29, hrv NULL, sleep=0) is overwritten once intervals.icu enriches it hours
# later. Self-throttled to 3h (health data finalizes slowly; hourly re-pulls add no
# value and spend API quota). GET-only + reads store/.intervals-config (never .env).
check_intervals_health_fetch() {
  local fetcher="$INSTALL_DIR/scripts/intervals_health_fetcher.py"
  [ -f "$fetcher" ] || return 0
  local state_file="$STATE_DIR/intervals-health-fetch.ts"
  if [ -f "$state_file" ]; then
    local last_run age
    last_run=$(cat "$state_file" 2>/dev/null || echo 0)
    age=$(( $(date +%s) - last_run ))
    [ "$age" -lt 10800 ] && return 0   # throttle: 3h
  fi
  date +%s > "$state_file"
  if [ "$DRY_RUN" -eq 1 ]; then log "DRY-RUN would: intervals_health_fetcher.py"; return 0; fi
  ( cd "$INSTALL_DIR" && python3 "$fetcher" ) >> "$STORE/intervals-health-fetch.log" 2>&1 || true
}

# Intervals.icu per-field staleness watchdog (card HEALTH-REFETCH, FIX 2 + FIX 3).
# The fetcher re-pulls the window, so a field that is STILL NULL past the ~36h
# finalization window means the upstream sync (watch -> intervals.icu) is stuck, not
# a fetch miss. This tick runs the watchdog, which alerts PER FIELD (incl. SLEEP and
# HRV) and re-alerts once per day while any field stays stale. Only when the
# dashboard is up so the inter-agent alert can actually deliver. Self-throttled to
# 6h (the finalization window is slow; no need to re-check each tick). Read-only.
check_intervals_health_staleness() {
  local watchdog="$INSTALL_DIR/scripts/intervals-health-staleness-watchdog.py"
  [ -f "$watchdog" ] || return 0
  dash_alive || return 0
  local state_file="$STATE_DIR/intervals-health-staleness.ts"
  if [ -f "$state_file" ]; then
    local last_run age
    last_run=$(cat "$state_file" 2>/dev/null || echo 0)
    age=$(( $(date +%s) - last_run ))
    [ "$age" -lt 21600 ] && return 0   # throttle: 6h
  fi
  date +%s > "$state_file"
  if [ "$DRY_RUN" -eq 1 ]; then log "DRY-RUN would: intervals-health-staleness-watchdog.py"; return 0; fi
  ( cd "$INSTALL_DIR" && python3 "$watchdog" ) >> "$STORE/intervals-health-staleness.log" 2>&1 || true
}

# n8n -> WSL2 dashboard bridge (card e4d64187). Windows-side n8n cannot reach
# 127.0.0.1:3420 (WSL2 loopback, PR#325 boot-hardening). Forwarder binds 0.0.0.0:3422
# inside WSL2. Pure Python3 stdlib, no socat needed. URL written to store/n8n-kanban-url.txt.
ensure_n8n_kanban_bridge() {
  local pid_file="$STATE_DIR/n8n-kanban-bridge.pid"
  local bridge="$INSTALL_DIR/scripts/n8n-kanban-bridge.py"
  local url_file="$STORE/n8n-kanban-url.txt"
  [ -f "$bridge" ] || return 0
  local wsl_ip
  wsl_ip=$(ip addr show eth0 2>/dev/null | awk '/inet /{print $2}' | cut -d/ -f1 | head -1)
  if [ -f "$pid_file" ]; then
    local pid; pid=$(cat "$pid_file" 2>/dev/null || echo "")
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null \
        && grep -q "n8n-kanban-bridge" /proc/"$pid"/cmdline 2>/dev/null; then
      [ -n "$wsl_ip" ] && printf 'http://%s:3422\n' "$wsl_ip" > "$url_file"
      return 0
    fi
    rm -f "$pid_file"
  fi
  if [ "$DRY_RUN" -eq 1 ]; then log "DRY-RUN would: start n8n-kanban-bridge.py on 0.0.0.0:3422"; return 0; fi
  # 9>&- so the bridge never inherits the supervisor's single-instance flock fd.
  # Without it the bridge outlives the supervisor while still holding the lock,
  # and the next supervisor start aborts with "another fleet-supervisor is
  # already running" -- observed live 2026-08-04, see the header note above.
  nohup python3 "$bridge" >> "$STORE/n8n-kanban-bridge.log" 2>&1 9>&- &
  local new_pid=$!
  echo "$new_pid" > "$pid_file"
  [ -n "$wsl_ip" ] && printf 'http://%s:3422\n' "$wsl_ip" > "$url_file"
  log "n8n-kanban-bridge: started (pid=$new_pid, url=http://${wsl_ip:-?}:3422)"
}

# Delivery-abandonment sentinel consumer (card d37df625). PR #130 writes a
# durable JSONL trail of every abandoned inter-agent message; this reads NEW
# lines each tick and escalates them OUT OF BAND (Telegram Bot API fallback),
# so a drop whose in-band alert was also lost no longer means a silent
# multi-hour gap. Gated behind store/delivery-sentinel-watch.enabled so MERGING
# the wiring is INERT -- the consumer only runs once an operator (Genesis/Forge)
# has validated the build on c12 and touched the flag, mirroring the
# ollama/tailscale deploy-flag pattern. The CLI itself is idempotent (a cursor
# file dedupes already-escalated drops + baselines history on first run), so the
# throttle below only bounds how often we spawn node.
delivery_sentinel_watch_enabled() { [ -f "$STORE/delivery-sentinel-watch.enabled" ]; }
delivery_sentinel_due() {        # -> 0 if the throttle window has elapsed, 1 if not
  local nextf="$STATE_DIR/delivery-sentinel.next" now next
  now=$(date +%s)
  [ -f "$nextf" ] || return 0
  next=$(cat "$nextf" 2>/dev/null || echo 0); case "$next" in (*[!0-9]*|'') next=0;; esac
  [ "$now" -ge "$next" ]
}
ensure_delivery_sentinel_watch() {
  delivery_sentinel_watch_enabled || return 0   # inert until operator-enabled
  local cli="$INSTALL_DIR/dist/delivery-sentinel-cli.js"
  [ -f "$cli" ] || { log "delivery-sentinel: dist/delivery-sentinel-cli.js missing -- run build; skipping"; return 0; }
  delivery_sentinel_due || return 0             # throttled this tick
  echo $(( $(date +%s) + DELIVERY_SENTINEL_THROTTLE_SECONDS )) > "$STATE_DIR/delivery-sentinel.next"
  if [ "$DRY_RUN" -eq 1 ]; then log "DRY-RUN would: node dist/delivery-sentinel-cli.js"; return 0; fi
  run env -u TMUX MARVEEN_ROOT="$INSTALL_DIR" "$NODE" "$cli" >> "$STORE/delivery-sentinel.log" 2>&1 \
    || log "delivery-sentinel: tick invocation failed (non-fatal, retries next window)"
}

# Delivery ACK-overdue consumer (card 1a99b7e2). PR #133 writes a pending-ack
# trail on inject of an ack_expected message; the in-process observer clears one
# once the recipient engages. This reads what stays OUTSTANDING (pending minus
# cleared) and escalates the ones overdue past the 15-min window OUT OF BAND
# (Telegram Bot API fallback), so an ack_expected delegation that never reached
# a turn no longer fails silently. Gated behind store/delivery-ack-watch.enabled
# so MERGING the wiring is INERT until an operator (Genesis/Forge) validates the
# build on c12 and touches the flag -- same pattern as the abandonment consumer.
delivery_ack_watch_enabled() { [ -f "$STORE/delivery-ack-watch.enabled" ]; }
delivery_ack_due() {             # -> 0 if the throttle window has elapsed, 1 if not
  local nextf="$STATE_DIR/delivery-ack.next" now next
  now=$(date +%s)
  [ -f "$nextf" ] || return 0
  next=$(cat "$nextf" 2>/dev/null || echo 0); case "$next" in (*[!0-9]*|'') next=0;; esac
  [ "$now" -ge "$next" ]
}
ensure_delivery_ack_watch() {
  delivery_ack_watch_enabled || return 0        # inert until operator-enabled
  local cli="$INSTALL_DIR/dist/delivery-ack-cli.js"
  [ -f "$cli" ] || { log "delivery-ack: dist/delivery-ack-cli.js missing -- run build; skipping"; return 0; }
  delivery_ack_due || return 0                  # throttled this tick
  echo $(( $(date +%s) + DELIVERY_ACK_THROTTLE_SECONDS )) > "$STATE_DIR/delivery-ack.next"
  if [ "$DRY_RUN" -eq 1 ]; then log "DRY-RUN would: node dist/delivery-ack-cli.js"; return 0; fi
  run env -u TMUX MARVEEN_ROOT="$INSTALL_DIR" "$NODE" "$cli" >> "$STORE/delivery-ack.log" 2>&1 \
    || log "delivery-ack: tick invocation failed (non-fatal, retries next window)"
}

# --- IDLE-NUDGE WATCHDOG (card 5899286b) -----------------------------------
# Obligation-driven idle detector: if a running agent has an open delegated
# task in agent_messages AND its tmux pane has been idle at the empty prompt
# for IDLE_NUDGE_GRACE_SECONDS, send a static resume nudge via send-keys.
#
# The two-predicate gate (pane idle + open obligation) ensures:
#   * A legitimately done agent (no open obligation) is never nudged.
#   * An agent mid-thinking/working (pane shows spinner/esc bar) is never
#     nudged even if an old obligation row exists from a prior turn.
#
# GATED: store/idle-nudge-watch.enabled must exist. MERGE IS INERT.
# Activate only after Thor's negative-fixture harness (845750ad) has proven
# the pane predicate does not false-positive on thinking/done panes.
idle_nudge_watch_enabled() { [ -f "$STORE/idle-nudge-watch.enabled" ]; }
idle_nudge_due() {
  local nextf="$STATE_DIR/idle-nudge.next" now next
  now=$(date +%s)
  [ -f "$nextf" ] || return 0
  next=$(cat "$nextf" 2>/dev/null || echo 0); case "$next" in (*[!0-9]*|'') next=0;; esac
  [ "$now" -ge "$next" ]
}

# Returns 0 (true) when the pane looks idle at the empty composer prompt.
# Returns 1 otherwise (working indicator, real input, modal, or unrecognized).
# Accepts the tmux session name as $1.
#
# Detection is delegated to the shared pane_capture_classify (lib/pane-idle.sh,
# card 089e78db) so this site and the sleep watchdog parse panes identically --
# ghost-text-aware (`capture-pane -e` + faint-SGR discrimination), fixing the old
# `^❯[[:space:]]*$` regex that never matched (empty composer is `❯`+U+00A0, and
# an autosuggestion is indistinguishable once ANSI is stripped).
#
# NOTE on the intentional asymmetry with the sleep watchdog: only `idle` counts as
# idle here (working AND ambiguous -> not idle). The debounce (pane_idle_accrue) is
# deliberately NOT applied at this site -- a false not-idle here only DELAYS a
# benign "please continue" nudge (the existing IDLE_NUDGE_GRACE window already
# absorbs transient frames), whereas at the sleep watchdog a false idle sleeps an
# agent mid-input = lost work, which is why debounce lives there.
pane_is_idle_at_prompt() {
  [ "$(pane_capture_classify "$1")" = "idle" ]
}

# Returns 0 (true) when the pane's recent scrollback contains an "API Error:
# Overloaded" (or equivalent) string, indicating the agent was interrupted by an
# API overload and dropped to idle -- NOT legitimately done. Detection-label only:
# callers may annotate log messages or adjust grace periods; this function never
# retries or sends any message on its own.
#
# Pattern rationale: "API Error.*overload" / "overload.*API Error" cover the TUI
# error header forms. " is/was (currently )?overloaded" catches the narrative
# form ("Claude is overloaded", "model is currently overloaded") while requiring
# the verb "is/was" immediately before "overloaded" to avoid matching benign
# discussions ("Claude handles overloaded queues", "overloaded_error type").
pane_has_overloaded_error() {
  local session="$1" pane_scroll
  # Capture more lines than pane_is_idle_at_prompt -- the error may appear above
  # the prompt and then the agent dropped straight to ❯.
  pane_scroll=$("$TMUX_BIN" capture-pane -t "=$session:" -p 2>/dev/null | tail -20)
  echo "$pane_scroll" | grep -qiE "API Error.*[Oo]verload|[Oo]verload.*API Error| (is|was) (currently )?overloaded"
}

# Returns 0 (true) when the agent has an active budget-pause marker
# (store/.$agent-budget-pause, written by opus-burn-monitor). An agent in
# budget-pause is silenced by design -- its inbox may accumulate but it is NOT
# stuck; callers skip obligation checks that would nudge or flag it as wedged.
# Fail-safe: missing / unreadable / expired marker -> NOT paused (never silence
# from uncertainty, same principle as the TS isBudgetPauseMarkerActive).
is_agent_budget_paused() {
  local agent="$1"
  # Slug guard: [a-z0-9-]+ only (mirrors TS AGENT_SLUG_RE in opus-burn-monitor.ts).
  # Blocks path traversal when constructing the marker path.
  [[ "$agent" =~ ^[a-z0-9-]+$ ]] || return 1
  local marker="$STORE/.$agent-budget-pause"
  [ -f "$marker" ] || return 1
  python3 -c "
import json, sys, time
try:
    with open(sys.argv[1]) as f: m = json.load(f)
    sys.exit(0 if time.time() * 1000 < m.get('expiresAt', 0) else 1)
except Exception: sys.exit(1)
" "$marker" 2>/dev/null
}

# Returns 0 (true) when agent has at least one open obligation: a delivered/
# pending agent_messages row to this agent with no completed_at, within the
# IDLE_NUDGE_LOOKBACK_SECONDS window.
agent_has_open_obligation() {
  local agent="$1" db count
  db="$(resolve_live_db)"
  [ -f "$db" ] || return 1
  count=$(python3 -c "
import sqlite3, sys, time
try:
    db = sqlite3.connect('$db')
    since = int(time.time()) - $IDLE_NUDGE_LOOKBACK_SECONDS
    row = db.execute(\"\"\"SELECT COUNT(*) FROM agent_messages
        WHERE to_agent=? AND status IN ('delivered','pending')
        AND completed_at IS NULL AND created_at > ?
        AND (status='pending' OR ack_expected!=0)\"\"\", ('$agent', since)).fetchone()
    print(row[0] if row else 0)
    db.close()
except Exception:
    print(0)
" 2>/dev/null)
  [ -n "$count" ] && [ "$count" -gt 0 ]
}

ensure_idle_nudge_watch() {
  idle_nudge_watch_enabled || return 0   # inert until operator-enabled (+ Thor 845750ad harness green)
  idle_nudge_due || return 0
  echo $(( $(date +%s) + IDLE_NUDGE_THROTTLE_SECONDS )) > "$STATE_DIR/idle-nudge.next"
  if [ "$DRY_RUN" -eq 1 ]; then log "DRY-RUN would: idle-nudge sweep all running agents"; return 0; fi

  local now agent idle_since_f idle_since idle_age
  now=$(date +%s)

  # Enumerate running agents via the dashboard API
  local running_agents
  running_agents=$(curl -sf --max-time 3 \
    -H "Authorization: Bearer $(cat "$STORE/.dashboard-token" 2>/dev/null)" \
    "http://127.0.0.1:$DASH_PORT/api/agents" 2>/dev/null \
    | python3 -c "import sys,json; [print(a['name']) for a in json.load(sys.stdin) if a.get('running')]" 2>/dev/null \
    || true)

  for agent in $running_agents; do
    # Sanitize: agent names must be alphanumeric/dash/underscore only
    # (defence-in-depth: blocks code injection into python3 -c and path traversal in idle-since-$agent)
    [[ "$agent" =~ ^[a-zA-Z0-9_-]+$ ]] || { log "skip agent: invalid name '$agent'"; continue; }
    local session="agent-$agent"
    # Skip non-existent sessions
    session_alive "$session" || { rm -f "$STATE_DIR/idle-since-$agent"; continue; }

    # Reset idle timer if pane is actively working
    if ! pane_is_idle_at_prompt "$session"; then
      rm -f "$STATE_DIR/idle-since-$agent"
      continue
    fi

    # Idle pane: only nudge if there is an open obligation
    if ! agent_has_open_obligation "$agent"; then
      rm -f "$STATE_DIR/idle-since-$agent"
      continue
    fi

    # Budget-paused: agent is silenced by design, not stuck -- skip nudge
    if is_agent_budget_paused "$agent"; then
      rm -f "$STATE_DIR/idle-since-$agent"
      continue
    fi

    # Track how long this agent has been idle with an open obligation
    idle_since_f="$STATE_DIR/idle-since-$agent"
    if [ ! -f "$idle_since_f" ]; then
      echo "$now" > "$idle_since_f"
      continue  # Grace period starts now
    fi
    idle_since=$(cat "$idle_since_f" 2>/dev/null || echo "$now")
    case "$idle_since" in (*[!0-9]*|'') idle_since="$now";; esac
    idle_age=$(( now - idle_since ))
    if [ "$idle_age" -lt "$IDLE_NUDGE_GRACE_SECONDS" ]; then
      continue  # Still within grace period -- do not nudge yet
    fi

    # Grace period elapsed with an open obligation and idle pane: nudge.
    # Detection-label: annotate whether the idle was caused by an API overload
    # (the most common stall cause) vs a legitimately-waiting idle.
    local overloaded_label=""
    pane_has_overloaded_error "$session" && overloaded_label=" [OVERLOADED-IDLE]"
    log "idle-nudge: $agent idle${overloaded_label} ${idle_age}s with open obligation -- sending resume nudge"
    "$TMUX_BIN" send-keys -t "=$session:" -l "$IDLE_NUDGE_TEXT"
    sleep 0.4
    "$TMUX_BIN" send-keys -t "=$session:" Enter
    rm -f "$idle_since_f"
  done
}

# --- CLI VERSION WATCH (card b1739f30) ------------------------------------
# pane-state.ts detectors are tied to specific footer/input-box patterns from a
# known CLI version (PANE_DETECTOR_BASELINE_CLI_VERSION). A Claude Code upgrade
# that changes those patterns can silently break idle/busy detection -- neither
# the test suite nor the sentinel catches this because they run against pre-captured
# fixtures, not live pane output. This function detects the upgrade automatically
# and fires a dead-pipe-proof HTTPS alert so an operator can run c12 smoke before
# activating any pane-dependent watchdog (idle-nudge, stuck-input, etc.).
cli_version_check_due() {
  local nextf="$STATE_DIR/cli-version-check.next" now next
  now=$(date +%s)
  [ -f "$nextf" ] || return 0
  next=$(cat "$nextf" 2>/dev/null || echo 0); case "$next" in (*[!0-9]*|'') next=0;; esac
  [ "$now" -ge "$next" ]
}
ensure_cli_version_watch() {
  cli_version_check_due || return 0
  echo $(( $(date +%s) + CLI_VERSION_CHECK_THROTTLE_SECONDS )) > "$STATE_DIR/cli-version-check.next"
  local claude_bin
  # CLAUDE_BIN_OVERRIDE: env-overridable for tests (same pattern as FLEET_SUPERVISOR_STORE).
  # Single-dash ${VAR-default}: default fires only when UNSET; empty string passes through
  # so tests can force the not-found path with CLAUDE_BIN_OVERRIDE="".
  claude_bin="${CLAUDE_BIN_OVERRIDE-$(command -v claude 2>/dev/null)}"
  [ -n "$claude_bin" ] || return 0
  [ -x "$claude_bin" ] || return 0
  local current_ver
  current_ver=$("$claude_bin" --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1) || return 0
  [ -n "$current_ver" ] || return 0
  local ver_file="$STATE_DIR/claude-cli-version.txt"
  if [ ! -f "$ver_file" ]; then
    echo "$current_ver" > "$ver_file"
    log "cli-version-watch: baseline recorded ($current_ver)"
    return 0
  fi
  local stored_ver
  stored_ver=$(cat "$ver_file" 2>/dev/null); case "$stored_ver" in (*[!0-9.]*|'') stored_ver="";; esac
  [ "$current_ver" != "$stored_ver" ] || return 0
  echo "$current_ver" > "$ver_file"
  # Card 56ad0fa3 (B1/B4): flag the drift so the pane-dependent watchdogs
  # (stuck-input, stuck-tool-call, wedged-queue) automatically STAND DOWN until a
  # c12 pane-detector smoke re-validates the new CLI render. The baseline above
  # is bumped only to stop re-alerting; this file is the enforced gate signal and
  # persists (read by pane-detector-gate.ts) until the smoke clears it via
  # `tsx scripts/pane-detector-smoke-clear.ts`. NOT auto-cleared here -- a silent
  # baseline bump that re-enabled the watchdogs would HIDE a detector-breaking
  # drift (the documented anti-pattern).
  echo "$current_ver" > "$STATE_DIR/cli-version-mismatch.txt"
  log "cli-version-watch: CLI changed ${stored_ver:-unknown} -> $current_ver -- pane watchdogs gated, c12 pane-detector smoke required"
  # Durable sentinel: write a JSON event so the drift is on record even if Telegram
  # sends fail (card ed4945a4). Written before dry-run check -- local file, no
  # external side effect, safe in all modes.
  echo "{\"ts\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"event\":\"cli-drift\",\"from\":\"${stored_ver:-unknown}\",\"to\":\"${current_ver}\"}" >> "$STATE_DIR/cli-drift-alerts.jsonl"
  if [ "$DRY_RUN" -eq 1 ]; then log "DRY-RUN would: send Telegram HTTPS alert for CLI version change"; return 0; fi
  local env_file="$INSTALL_DIR/agents/chad/.claude/channels/telegram/.env" token
  token=$(grep 'TELEGRAM_BOT_TOKEN=' "$env_file" 2>/dev/null | cut -d= -f2- | tr -d '[:space:]') || true
  if [ -z "$token" ]; then
    # Fallback: main agent token from root .env (same chat_id, different bot)
    token=$(grep 'TELEGRAM_BOT_TOKEN=' "$INSTALL_DIR/.env" 2>/dev/null | cut -d= -f2- | tr -d '[:space:]') || true
    [ -n "$token" ] && log "cli-version-watch: chad token absent, using fallback token"
  fi
  if [ -n "$token" ] && [ -n "$CURL" ]; then
    "$CURL" -sf --max-time 10 \
      "https://api.telegram.org/bot${token}/sendMessage" \
      -d "chat_id=8643929442" \
      --data-urlencode "text=[Chad] Claude Code CLI frissult: ${stored_ver:-ismeretlen} -> ${current_ver}. A pane-fuggo watchdogok (stuck-input, stuck-tool-call, wedged-queue) AUTOMATIKUSAN lealltak, amig egy c12 pane-detektor smoke le nem fut az uj CLI-n. Ha a smoke PASS: futtasd 'tsx scripts/pane-detector-smoke-clear.ts' -- ez rogziti a verziot es ujraengedi a watchdogokat." \
      >/dev/null 2>&1 \
      && log "cli-version-watch: HTTPS alert sent" \
      || log "cli-version-watch: HTTPS alert failed (non-fatal)"
  else
    log "cli-version-watch: no telegram token available -- alert suppressed"
  fi
}

# --- one supervision pass --------------------------------------------------
# Credential locations, env-overridable so the reconcile unit test can isolate
# them into a temp dir (same pattern as FLEET_SUPERVISOR_STORE) without touching
# the live tokens.
MAIN_CRED="${FLEET_MAIN_CRED:-$HOME/.claude/.credentials.json}"
AGENTS_DIR="${FLEET_AGENTS_DIR:-$INSTALL_DIR/agents}"

# Echo the numeric claudeAiOauth.expiresAt from a credentials file, or nothing
# on any error (missing / corrupt / not-a-cred-file). Used to compare token
# freshness between a drifted standalone file and the main token.
cred_expires_at() {
  python3 - "$1" 2>/dev/null <<'PY'
import sys, json
try:
    with open(sys.argv[1]) as fh:
        d = json.load(fh)
    print(int(d["claudeAiOauth"]["expiresAt"]))
except Exception:
    pass
PY
}

# Keep every sub-agent's OAuth credentials a symlink to the single main token
# ($HOME/.claude/.credentials.json), which auto-refreshes. A sub-agent's Claude
# can refresh via atomic-rename, which silently replaces the symlink with a
# standalone file -- it then drifts to its own expiry and prompts for re-auth
# (the dave/thor outage on 2026-06-05). Reconcile every tick so it self-heals.
#
# PROMOTE-ON-DRIFT (2026-06-08): only ever re-linking a drifted agent back to
# main DISCARDS the fresh token that agent's Claude just minted -- so the fleet
# kept riding the EXPIRED main token until something else happened to refresh it
# (the 2026-06-08 outage: hibiki refreshed at 11:55, main not updated until 12:57,
# and in between Genesis+Claudia hit re-auth prompts and froze). Fix: when a
# drifted standalone token is NEWER than main, PROMOTE it up to main first, so a
# refresh by ANY agent heals the single shared token for everyone.
reconcile_agent_creds() {
  local main="$MAIN_CRED"
  [ -e "$main" ] || return 0
  local f
  for f in "$AGENTS_DIR"/*/.claude-config/.credentials.json; do
    [ -e "$f" ] || continue
    # Already the correct symlink? leave it.
    if [ -L "$f" ] && [ "$(readlink "$f")" = "$main" ]; then
      continue
    fi
    # Drifted into a standalone file (a sub-agent refreshed in place). Back it up,
    # promote it to main if it is newer, then re-link. A wrong-target symlink (the
    # else case below) just gets re-linked -- a symlink carries no fresh token.
    if [ ! -L "$f" ]; then
      cp -a "$f" "$f.drift-$(date +%Y%m%d-%H%M%S)" 2>/dev/null
      local agent fexp mexp
      agent="$(basename "$(dirname "$(dirname "$f")")")"
      fexp="$(cred_expires_at "$f")"
      mexp="$(cred_expires_at "$main")"
      # Promote when the drifted token parses AND (main is unparseable OR older).
      if [ -n "$fexp" ] && { [ -z "$mexp" ] || [ "$fexp" -gt "$mexp" ]; }; then
        local tmp="$main.promote.$$"
        if cp "$f" "$tmp" 2>/dev/null && chmod 600 "$tmp" 2>/dev/null && mv -f "$tmp" "$main" 2>/dev/null; then
          log "creds: $agent refreshed the token (exp $fexp > main ${mexp:-none}) -- promoted to main, re-linking"
        else
          rm -f "$tmp" 2>/dev/null
          log "creds: $agent drifted (newer) but promote to main FAILED -- re-linking to main"
        fi
      else
        log "creds: $agent drifted to standalone file (not newer) -- re-linking to main token"
      fi
    fi
    ln -sf "$main" "$f"
  done
}

# guard_presence_check -- OPS-207 (5344f42b): session-independent guard-presence
# firewall. Runs every tick (60s) regardless of which agent sessions are alive.
# If .guard/guardrail-permission-rules.py is missing or differs from the canonical
# scripts/hooks/ copy, restore it silently. This is the minimum recovery that must
# survive any single agent death.
#
# Constraints: idempotent; only restores from the committed canonical source (not
# a promotion); never modifies scripts/hooks/; no agent session dependency.
guard_presence_check() {
  local canon="$INSTALL_DIR/scripts/hooks/guardrail-permission-rules.py"
  local live="$INSTALL_DIR/.guard/guardrail-permission-rules.py"

  # If the canonical source is itself missing, that is a more serious fleet state;
  # log at WARN level and return -- tick continues either way.
  if [ ! -f "$canon" ]; then
    log "guard_presence_check: WARN canonical $canon missing -- fleet in degraded state, cannot auto-restore"
    return
  fi

  _gpc_restore() {
    mkdir -p "$(dirname "$live")" 2>/dev/null || true
    if cp "$canon" "$live" 2>/dev/null; then
      python3 -c 'import py_compile,sys; py_compile.compile(sys.argv[1],doraise=True)' "$live" 2>/dev/null \
        && log "guard_presence_check: restore OK (py_compile pass)" \
        || log "guard_presence_check: WARN -- py_compile failed after restore"
    else
      log "guard_presence_check: WARN -- cp failed, live guard still absent/stale"
    fi
  }

  if [ ! -f "$live" ]; then
    log "guard_presence_check: MISSING $live -- restoring from canonical"
    _gpc_restore
    return
  fi

  local h_canon h_live
  h_canon=$(sha256sum "$canon" 2>/dev/null | cut -d' ' -f1) || return
  h_live=$(sha256sum  "$live"  2>/dev/null | cut -d' ' -f1) || return
  if [ "$h_canon" != "$h_live" ]; then
    log "guard_presence_check: HASH MISMATCH (live $h_live != canon $h_canon) -- restoring"
    _gpc_restore
  fi
}

# --- FLEET WEDGE SWEEP (OPS/96ef336a) ----------------------------------------
# Periodic (~5 min) classification of all known agent sessions.
# Classifies: dead | asleep(sleep-eligible, by-design) |
#             wedge-G1(enter-stuck) | wedge-G2(usage-limit) |
#             wedge-G6(session-feedback modal) | healthy.
# Sends ONE marveen inter-agent message when any agent is stuck beyond what the
# per-agent watchdogs handle automatically. Dead agents are auto-recovered by
# their watchdogs; asleep agents are down by design (sleep-eligible.txt set, 0
# processes after recycle) -- NOT dead; only wedge states that need operator
# action are flagged here.
#
# Pane classification is delegated to dist/pane-classify-cli.js (card c72ec834)
# which wraps the canonical tail-scoped detectors from pane-state.ts (same
# source of truth as sleep-agent-watchdog). ONE node spawn per sweep (batch
# mode) avoids N cold-starts. Falls back to bare-substring on missing CLI.
#
# Agent list is env-overridable (FLEET_TEST_SWEEP_AGENTS) so tests can inject a
# small subset without forking a real tmux.
#
# wedge_sleep_suppress <agent> <now>: true iff <agent> is a sleep-managed agent
# that is correctly idle -- sleep-eligible AND has NO wake-obligation (undelivered
# msg / in_progress card / due task, per sg_should_wake). Such an agent briefly
# session-alive in its wake-to-check window and showing a usage-limit/Press-Enter
# pane is EXPECTED, not wedged (card OPS/aec0be4a). Degrade-safe: if sleep-guard.sh
# did not load (sg_should_wake absent), never suppress -> fall back to flagging,
# i.e. the pre-aec0be4a behaviour. G6 (feedback modal) is NOT suppressed here --
# it is owned by b0e189fb/OPS-232.
wedge_sleep_suppress() {
  local n="$1" now="$2"
  command -v sg_should_wake >/dev/null 2>&1 || return 1
  is_sleep_eligible "$n" || return 1
  ! sg_should_wake "$(resolve_live_db)" "$n" "$now"
}

# g6_inbox_draining <agent>: returns 0 (true) if the agent has delivered inter-agent
# messages recently, which proves it is draining its queue and healthy (b0e189fb).
# Used as an effect-corroboration safety gate before escalating a G6 flag: if the
# agent IS processing, suppress the flag even on a confirmed 2nd strike (the survey
# modal is transient/noise, not a real wedge). Fail-open: if the DB is unreachable
# or the query fails, return 1 so the 2-strike verdict is not suppressed silently.
#
# Card 9644ed7c migrates this onto the shared effect_drain_check primitive, BUT
# behind DETECTOR_COMMON_ENABLED so the migration ships inert (flag=0 keeps the
# legacy inline query = exact pre-migration behaviour; flag=1 routes to the shared,
# argv-hardened primitive in lib/detector-common.sh). One canary flip activates the
# whole migrated detector-common family (see g6_apply_2strike). Fail-open both ways:
# DB unreachable / primitive absent -> return 1 (not-draining), so a real wedge is
# never silently suppressed.
g6_inbox_draining() {
  local n="$1" recent db
  if [ "${DETECTOR_COMMON_ENABLED:-0}" = "1" ] && command -v effect_drain_check >/dev/null 2>&1; then
    effect_drain_check "$n"
    return $?
  fi
  # Legacy inline path (flag=0 / detector-common absent).
  db=$(resolve_live_db 2>/dev/null) || return 1
  [ -f "$db" ] || return 1
  recent=$(AGENT_ID="$n" python3 -c "
import sqlite3, sys, time, os
try:
    agent_id = os.environ.get('AGENT_ID', '')
    db = sqlite3.connect('$db')
    since = int(time.time()) - ${FLEET_WEDGE_SWEEP_INTERVAL:-300}
    row = db.execute(
        \"SELECT COUNT(*) FROM agent_messages WHERE to_agent=? AND delivered_at > ?\",
        (agent_id, since)).fetchone()
    print(row[0] if row else 0)
    db.close()
except Exception:
    print(0)
" 2>/dev/null) || return 1
  [ "${recent:-0}" -gt 0 ]
}

# g6_strike_clear <agent>: reset the G6 strike/latch state for an agent observed
# healthy. Uses the shared strike_clear primitive (removes strike-g6-<n> + its
# latch) when detector-common is present; degrades to removing the legacy inline
# strike file otherwise.
g6_strike_clear() {
  if [ "${DETECTOR_COMMON_ENABLED:-0}" = "1" ] && command -v strike_clear >/dev/null 2>&1; then
    strike_clear "g6-$1" "$STATE_DIR"
  else
    # chad S1 hardening (card 9644ed7c S2 AC): validate the agent token before the
    # legacy rm -- defense-in-depth atop the Phase-3 roster-guard that already
    # rejects traversal tokens. Byte-identical for any valid agent name (the only
    # tokens that reach here); if detector-common did not load, fall back to the
    # original unguarded rm so flag=0 behaviour is unchanged.
    if command -v _dc_valid_agent >/dev/null 2>&1; then
      _dc_valid_agent "$1" && rm -f "$STATE_DIR/g6-strike-$1"
    else
      rm -f "$STATE_DIR/g6-strike-$1"
    fi
  fi
}

# g6_apply_2strike <agent> <now>
# 2-strike persistence + TOCTOU-guarded auto-dismiss for the CC session-feedback
# modal (b0e189fb + e167dd08, migrated to detector-common in 9644ed7c).
# Communicates result via _G6_RESULT (caller reads):
#   first_strike : 1st detection (or latch-suppressed re-detection); no flag yet
#   suppressed   : 2nd strike but inbox is draining (agent healthy); no flag
#   dismissed    : 2nd strike confirmed, modal re-verified, send-keys 0 sent
#   toctou       : 2nd strike but modal cleared before re-verify; no send, no flag
# Persistence is the shared strike_gate (2-strike + confirmed-latch so a modal
# that self-clears next turn never reaches 2, and a just-dismissed modal does not
# re-trigger a second send-keys within the latch window), used ONLY when
# DETECTOR_COMMON_ENABLED=1. The migration ships inert: flag=0 (default) keeps the
# inline 2-strike (no latch) = the exact pre-migration behaviour, so deploy changes
# nothing and a single canary flip activates the migrated family. Side-effects: may
# write/remove strike/latch files under $STATE_DIR, may call send-keys.
_G6_RESULT=""
g6_apply_2strike() {
  local _n="$1" _now="$2" _reverify _confirmed=1
  _G6_RESULT=""
  if [ "${DETECTOR_COMMON_ENABLED:-0}" = "1" ] && command -v strike_gate >/dev/null 2>&1; then
    # Shared 2-strike + confirmed-latch. Class-scope the key as "g6-<n>" so sibling
    # detector arms never collide on one agent's strike file. strike_gate returns 0
    # only on a confirmed 2nd strike within the window.
    if strike_gate "g6-$_n" "$STATE_DIR" "${G6_STRIKE_WINDOW:-600}"; then
      _confirmed=0
    fi
  else
    # Inert default (flag=0) / degrade-safe (detector-common absent): inline 2-strike
    # (no latch) -- the exact pre-migration behaviour.
    local _strikef="$STATE_DIR/g6-strike-$_n" _strike_ts
    if [ ! -f "$_strikef" ]; then
      printf '%s\n' "$_now" > "$_strikef"
    else
      _strike_ts=$(cat "$_strikef" 2>/dev/null || echo 0)
      case "$_strike_ts" in (*[!0-9]*|'') _strike_ts=0;; esac
      if [ $(( _now - _strike_ts )) -gt "${G6_STRIKE_WINDOW:-600}" ]; then
        printf '%s\n' "$_now" > "$_strikef"   # stale: reset to first strike
      else
        rm -f "$_strikef"
        _confirmed=0
      fi
    fi
  fi
  if [ "$_confirmed" -ne 0 ]; then
    _G6_RESULT="first_strike"
    return 0
  fi
  # Confirmed 2nd strike.
  if g6_inbox_draining "$_n"; then
    # Agent is actively draining its inbox: healthy despite modal, suppress.
    _G6_RESULT="suppressed"
    return 0
  fi
  # Re-verify before sending to guard against TOCTOU (modal may self-clear between
  # classification and this action; a blind '0' would land in the agent's live
  # prompt if the TUI already dismissed it).
  _reverify=$("$TMUX_BIN" capture-pane -t "=agent-$_n:0.0" -p 2>/dev/null) || _reverify=""
  case "$_reverify" in
    *"How is Claude doing this session"*|*"Share feedback"*|*"How would you rate"*)
      # Modal confirmed: dismiss (static '0' key -- no dynamic content, safe).
      "$TMUX_BIN" send-keys -t "=agent-$_n:0.0" '0'
      log "G6 auto-dismiss: sent 0 to agent-$_n (confirmed)"
      _G6_RESULT="dismissed" ;;
    *)
      # Modal cleared between capture and re-verify: skip, no send.
      log "G6 auto-dismiss: modal cleared in agent-$_n (TOCTOU guard)"
      _G6_RESULT="toctou" ;;
  esac
}

# wedge_arm_2strike <class> <agent>
# 2-strike persistence for a wedge arm WITHOUT any recovery side-effect (unlike
# g6_apply_2strike, which also sends keys). Returns 0 (flag) ONLY on a confirmed
# 2nd consecutive strike within the window; non-0 (silent) on the 1st strike.
# Used by G1 (card 9644ed7c S2): the per-arm FP mapping identified G1's remaining
# FP as transient-flash (a "Press Enter" that self-clears on the next sweep), which
# a single-observation flag mis-reports; 2-strike is the correct primitive. G2 does
# NOT use this (its root is stale-scrollback -> tail-scope, handled separately).
# flag=0 / detector-common absent -> return 0 (immediate flag = exact pre-S2
# behaviour), so the migration ships inert behind DETECTOR_COMMON_ENABLED.
wedge_arm_2strike() {
  local _class="$1" _n="$2"
  if [ "${DETECTOR_COMMON_ENABLED:-0}" = "1" ] && command -v strike_gate >/dev/null 2>&1; then
    strike_gate "${_class}-${_n}" "$STATE_DIR" "${WEDGE_STRIKE_WINDOW:-600}"
    return $?
  fi
  return 0
}

# wedge_arm_strike_clear <class> <agent>: reset an arm's strike/latch when the pane
# is observed healthy, so strikes must be CONSECUTIVE (two non-adjacent flashes do
# not falsely confirm). No-op under flag=0 / detector-common absent (that path never
# writes an arm strike file).
wedge_arm_strike_clear() {
  if [ "${DETECTOR_COMMON_ENABLED:-0}" = "1" ] && command -v strike_clear >/dev/null 2>&1; then
    strike_clear "$1-$2" "$STATE_DIR"
  fi
}

# g1_apply_send_enter <agent>
# G1 enter-stuck RECOVERY (card 9644ed7c S3) -- the first new-live-effect slice.
# Detection is IDENTICAL to S2 (wedge_arm_2strike g1): returns 0 to flag :G1 on a
# confirmed 2nd strike (or immediately at flag=0), non-0 (silent) on the 1st strike.
# S3 ADDS a real `send-keys Enter` recovery as a side-effect on the confirmed path,
# gated by three guards so it is safe on a live agent:
#   (a) confirmed 2-strike  [wedge_arm_2strike, above]  -- persistent, not a flash
#   (c) effect_drain_check  -- an actively inbox-draining agent is not stuck -> suppress
#   (b) TOCTOU re-verify    -- re-capture; if 'Press Enter' is GONE, ABORT (the agent
#                              self-resolved; never inject Enter into a live prompt)
# The send is a NEW LIVE EFFECT: it fires ONLY under DETECTOR_COMMON_ENABLED=1
# (flag=0 = detect-only = exact pre-S3 behaviour; flag=1 activates only at the
# family-end canary flip). The :G1 detection flag is byte-identical to S2 in EVERY
# case -- S3 adds the recovery side-effect, not a detection change. 'Press Enter' is
# Claude Code's own continuation prompt, where Enter is the mode-correct safe key;
# the marker-present re-verify (b) confirms that mode before sending (SUBMIT-vs-CLEAR).
_G1_RESULT=""
g1_apply_send_enter() {
  local _n="$1" _reverify _rc
  _G1_RESULT=""
  wedge_arm_2strike g1 "$_n"; _rc=$?
  if [ "$_rc" -ne 0 ]; then
    _G1_RESULT="first_strike"
    return "$_rc"                 # silent (flag=1 1st strike) -- not flagged, no send
  fi
  _G1_RESULT="flagged"
  # Recovery only under flag=1; flag=0 keeps the exact pre-S3 detect-only behaviour.
  [ "${DETECTOR_COMMON_ENABLED:-0}" = "1" ] || return 0
  # (c) drain-suppress: an actively inbox-draining agent is not actually stuck.
  if command -v effect_drain_check >/dev/null 2>&1 && effect_drain_check "$_n"; then
    _G1_RESULT="drain_suppress"
    return 0
  fi
  # (b) TOCTOU re-verify directly before the send, with MARKER-NARROWING (card
  # 9644ed7c S3 adversarial-fixture, chad). The detection regex /press enter/i is
  # BROAD: assistant prose ("...press enter...") or an injected channel message that
  # contains "press enter" in the tail would otherwise trigger a live Enter ->
  # submitting injected content (prompt-injection-adjacent escalation). So the SEND
  # re-verify narrows to CC's canonical continuation-prompt phrase "Press Enter to
  # continue" (case-insensitive), NOT bare "press enter". Detection (the :G1 flag)
  # stays BROAD = safe over-report; only the destructive live-effect SEND tightens
  # (safe-fail: a genuine prompt with different wording just does not auto-recover).
  # Residual (an exact-phrase injection landing as the active prompt) is the
  # staged-input-wedge domain (src/web/staged-wedge-probe.ts), reviewed separately.
  _reverify=$("$TMUX_BIN" capture-pane -t "=agent-$_n:0.0" -p 2>/dev/null) || _reverify=""
  case "$(printf '%s' "$_reverify" | tr '[:upper:]' '[:lower:]')" in
    *"press enter to continue"*)
      "$TMUX_BIN" send-keys -t "=agent-$_n:0.0" Enter
      log "G1 auto-recover: sent Enter to agent-$_n (confirmed enter-stuck)"
      _G1_RESULT="sent_enter" ;;
    *)
      log "G1 auto-recover: no genuine CC continuation prompt in agent-$_n (TOCTOU guard / marker-narrow abort)"
      _G1_RESULT="toctou" ;;
  esac
  return 0
}

# g2_apply_recover <agent> <now>
# G2 usage-limit modal auto-dismiss (card 9644ed7c G2+G3).
# Same shape as g1_apply_send_enter: 2-strike + drain-suppress + TOCTOU re-verify
# + live-effect (Escape then 0) ONLY under DETECTOR_COMMON_ENABLED=1.
# _G2_RESULT: first_strike | drain_suppress | dismissed | toctou
_G2_RESULT=""
g2_apply_recover() {
  local _n="$1" _now="$2" _reverify _rc
  _G2_RESULT=""
  wedge_arm_2strike g2 "$_n"; _rc=$?
  if [ "$_rc" -ne 0 ]; then
    _G2_RESULT="first_strike"
    return "$_rc"
  fi
  _G2_RESULT="flagged"
  [ "${DETECTOR_COMMON_ENABLED:-0}" = "1" ] || return 0
  if command -v effect_drain_check >/dev/null 2>&1 && effect_drain_check "$_n"; then
    _G2_RESULT="drain_suppress"
    return 0
  fi
  _reverify=$("$TMUX_BIN" capture-pane -t "=agent-$_n:0.0" -p 2>/dev/null) || _reverify=""
  case "$_reverify" in
    *"Stop and wait for limit to reset"*|*"Usage limit"*|*"usage limit"*)
      "$TMUX_BIN" send-keys -t "=agent-$_n:0.0" Escape
      sleep 0.1
      "$TMUX_BIN" send-keys -t "=agent-$_n:0.0" '0'
      log "G2 auto-dismiss: sent Escape+0 to agent-$_n (usage-limit modal confirmed)"
      _G2_RESULT="dismissed" ;;
    *)
      log "G2 auto-dismiss: modal cleared in agent-$_n (TOCTOU guard)"
      _G2_RESULT="toctou" ;;
  esac
  return 0
}

# g3_apply_recover <agent> <now>
# G3 login-box auto-dismiss (card 9644ed7c G2+G3, ba53fdee follow-up).
# 2-strike + TOCTOU re-verify + Escape ONLY under DETECTOR_COMMON_ENABLED=1.
# _G3_RESULT: first_strike | dismissed | toctou
_G3_RESULT=""
g3_apply_recover() {
  local _n="$1" _now="$2" _reverify _rc
  _G3_RESULT=""
  wedge_arm_2strike g3 "$_n"; _rc=$?
  if [ "$_rc" -ne 0 ]; then
    _G3_RESULT="first_strike"
    return "$_rc"
  fi
  _G3_RESULT="flagged"
  [ "${DETECTOR_COMMON_ENABLED:-0}" = "1" ] || return 0
  _reverify=$("$TMUX_BIN" capture-pane -t "=agent-$_n:0.0" -p 2>/dev/null) || _reverify=""
  case "$_reverify" in
    *"claude.ai/login"*|*"claude.ai/oauth"*|*"Sign in to Claude"*|*"To sign in"*|*"open this URL in your browser"*)
      "$TMUX_BIN" send-keys -t "=agent-$_n:0.0" Escape
      log "G3 auto-dismiss: sent Escape to agent-$_n (login-box confirmed)"
      _G3_RESULT="dismissed" ;;
    *)
      log "G3 auto-dismiss: login box cleared in agent-$_n (TOCTOU guard)"
      _G3_RESULT="toctou" ;;
  esac
  return 0
}

fleet_wedge_sweep() {
  local now throttle_key last
  now=$(date +%s)
  throttle_key="$STATE_DIR/fleet-wedge-sweep.last"
  last=$(cat "$throttle_key" 2>/dev/null || echo 0)
  [ $(( now - last )) -lt "${FLEET_WEDGE_SWEEP_INTERVAL:-300}" ] && return 0
  echo "$now" > "$throttle_key"

  local agents="${FLEET_TEST_SWEEP_AGENTS:-radar inkwell forge chad thor claudia hibiki devil-advocate bond scout gyore percy buster dave gelim gourmet servo-skull}"
  local dead_list="" asleep_list="" wedged_list="" dismissed_list="" napping_list="" healthy_count=0 n session

  # --- Phase 1: classify liveness; collect pane captures for alive sessions ---
  local sweep_tmp live_agents=""
  # Fail-closed: if mktemp -d fails (e.g. /tmp full) abort rather than writing
  # pane captures to paths under filesystem root (card 66ee9265 N2).
  sweep_tmp=$(mktemp -d) || { log "fleet_wedge_sweep: mktemp -d failed, aborting sweep"; return 1; }
  # shellcheck disable=SC2064
  trap "rm -rf '$sweep_tmp'" RETURN

  local pane_text
  for n in $agents; do
    # Roster-guard: reject path-like or blank tokens before any processing (7da7e487).
    case "$n" in */*|*' '*) continue ;; esac
    session="agent-$n"
    if ! session_alive "$session"; then
      # Sleep-eligible agents are down BY DESIGN after recycle (0 processes),
      # not dead. Classifying them as dead conflates by-design sleep with a
      # crash and is misleading (card 55219b86, marveen FP dimension 2).
      if is_sleep_eligible "$n"; then
        asleep_list="$asleep_list $n"
      else
        dead_list="$dead_list $n"
      fi
      continue
    fi
    pane_text=$("$TMUX_BIN" capture-pane -t "=$session:0.0" -p 2>/dev/null) || { healthy_count=$((healthy_count+1)); continue; }
    printf '%s' "$pane_text" > "$sweep_tmp/$n"
    live_agents="$live_agents $n"
  done

  # --- Phase 2: batch classify (single node spawn) ---
  local state_map="" classify_cli="$INSTALL_DIR/dist/pane-classify-cli.js"
  if [ -n "$live_agents" ] && [ -n "$NODE" ] && [ -f "$classify_cli" ]; then
    local _batch_json
    # Step 2a: build JSON {agent: pane_text} from temp files.
    _batch_json=$(python3 -c "
import sys, json, os
pane_dir = sys.argv[1]
agents = sys.argv[2:]
batch = {}
for a in agents:
    try:
        with open(os.path.join(pane_dir, a), errors='replace') as f:
            batch[a] = f.read()
    except Exception:
        batch[a] = ''
sys.stdout.write(json.dumps(batch))
" "$sweep_tmp" $live_agents 2>/dev/null) || true
    # Step 2b: classify via node CLI (batch) + parse result into agent:state lines.
    if [ -n "$_batch_json" ]; then
      state_map=$(printf '%s' "$_batch_json" \
        | "$NODE" "$classify_cli" 2>/dev/null \
        | python3 -c "
import sys, json
try:
    r = json.load(sys.stdin)
    for a, s in r.items(): print(str(a) + ':' + str(s))
except Exception:
    pass
" 2>/dev/null) || true
    fi
  fi

  # --- Phase 3: apply wedge logic ---
  if [ -n "$state_map" ]; then
    local _agent _state
    while IFS=: read -r _agent _state; do
      [ -z "$_agent" ] && continue
      # Roster-guard: reject path-like or blank tokens (defensive, b0e189fb).
      case "$_agent" in */*|*' '*) continue ;; esac
      case "$_state" in
        limit)
          if wedge_sleep_suppress "$_agent" "$now"; then napping_list="$napping_list $_agent"
          else
            g2_apply_recover "$_agent" "$now"
            case "$_G2_RESULT" in
              dismissed) dismissed_list="$dismissed_list ${_agent}:G2" ;;
              first_strike) ;; # silent first strike, no flag yet
              *) wedged_list="$wedged_list ${_agent}:G2" ;;
            esac
          fi ;;
        survey)
          # 2-strike persistence + TOCTOU-guarded auto-dismiss (b0e189fb / e167dd08).
          g6_apply_2strike "$_agent" "$now"
          case "$_G6_RESULT" in dismissed) dismissed_list="$dismissed_list ${_agent}:G6" ;; esac ;;
        enter)
          # 2-strike detection (S2) + TOCTOU/drain-guarded send-Enter recovery (S3,
          # flag=1 only). g1_apply_send_enter returns the SAME flag semantics as
          # wedge_arm_2strike, so detection is byte-identical to S2.
          if wedge_sleep_suppress "$_agent" "$now"; then napping_list="$napping_list $_agent"
          elif g1_apply_send_enter "$_agent"; then wedged_list="$wedged_list ${_agent}:G1"; fi ;;
        login)
          # G3: OAuth re-auth box. 2-strike + TOCTOU re-verify + Escape recovery
          # (card 9644ed7c G2+G3, ba53fdee follow-up). Now wired.
          g3_apply_recover "$_agent" "$now"
          case "$_G3_RESULT" in
            dismissed) dismissed_list="$dismissed_list ${_agent}:G3" ;;
            first_strike) ;; # silent first strike, no flag yet
            *) wedged_list="$wedged_list ${_agent}:G3" ;;
          esac ;;
        *) healthy_count=$((healthy_count+1))
           g6_strike_clear "$_agent"              # reset G6 strike on healthy pane
           wedge_arm_strike_clear g1 "$_agent"    # reset G1 strike (consecutive-strike)
           wedge_arm_strike_clear g2 "$_agent"    # reset G2 strike (usage-limit)
           wedge_arm_strike_clear g3 "$_agent" ;; # reset G3 strike (login-box)
      esac
    done <<< "$state_map"
  else
    # Degraded fallback: node CLI unavailable -- bare-substring on saved panes.
    local _pane_text _g2_scan _g1_scan
    for n in $live_agents; do
      # Roster-guard: reject path-like tokens (defensive, b0e189fb).
      case "$n" in */*|*' '*) continue ;; esac
      _pane_text=$(cat "$sweep_tmp/$n" 2>/dev/null) || continue
      # Tail-scope the G2/G1 arms to mirror the Phase-2 classifier (G2=18, G1=10)
      # when detector-common is enabled: a marker that scrolled above the tail is
      # stale-scrollback, not an active wedge (card 9644ed7c S2, FP root per per-arm
      # mapping). flag=0 keeps the exact pre-S2 full-pane match (deploy-neutral; one
      # canary flip activates it with the rest of the migrated family).
      _g2_scan="$_pane_text"; _g1_scan="$_pane_text"
      if [ "${DETECTOR_COMMON_ENABLED:-0}" = "1" ]; then
        _g2_scan=$(printf '%s\n' "$_pane_text" | tail -n "${G2_TAIL_LINES:-18}")
        _g1_scan=$(printf '%s\n' "$_pane_text" | tail -n "${G1_TAIL_LINES:-10}")
      fi
      # G2 bare-substring fallback (card c72ec834). The old globs
      # (*Usage limit*|*weekly limit*|*credit*|*budget*) were both too LOOSE --
      # bare "credit"/"budget"/"weekly limit" match ordinary discussion vocabulary
      # (inkwell LIVE-FP 2026-10-06: healthy idle pane flagged G2 across 3 sweeps)
      # -- and too NARROW -- the real "Stop and wait for limit to reset" menu
      # contains none of them (a false negative). Mirror the canonical
      # detectsUsageLimitMenu (pane-state.ts) STRONG + specific phrases instead:
      # the menu option line and the unambiguous "hit/reached your usage/session
      # limit" phrasings. The '/clear to save Xk tokens' banner and prose about
      # budgets/credits no longer match.
      if printf '%s\n' "$_g2_scan" | grep -qiE "stop and wait for limit to reset|you'?ve (hit|reached) your (usage|session) limit|(usage|session) limit reached|claude usage limit"; then
        if wedge_sleep_suppress "$n" "$now"; then napping_list="$napping_list $n"
        else wedged_list="$wedged_list ${n}:G2"; fi
      elif case "$_g1_scan" in *"Press Enter"*|*"press enter"*) true ;; *) false ;; esac; then
        if wedge_sleep_suppress "$n" "$now"; then napping_list="$napping_list $n"
        elif g1_apply_send_enter "$n"; then wedged_list="$wedged_list ${n}:G1"; fi
      elif case "$_pane_text" in *"How is Claude doing this session"*|*"Share feedback"*|*"How would you rate"*) true ;; *) false ;; esac; then
        # 2-strike persistence + TOCTOU-guarded auto-dismiss (b0e189fb / e167dd08).
        g6_apply_2strike "$n" "$now"
        case "$_G6_RESULT" in dismissed) dismissed_list="$dismissed_list ${n}:G6" ;; esac
      else
        healthy_count=$((healthy_count+1))
        g6_strike_clear "$n"              # reset G6 strike on healthy pane
        wedge_arm_strike_clear g1 "$n"    # reset G1 strike (consecutive-strike)
      fi
    done
  fi

  # Only alert on wedge states or auto-dismissals (dead = watchdog auto-recovers).
  [ -z "$wedged_list" ] && [ -z "$dismissed_list" ] && return 0

  local msg="fleet-wedge-sweep: wedged:${wedged_list# } dismissed:${dismissed_list# } napping:${napping_list# } dead:${dead_list# } asleep:${asleep_list# } healthy:${healthy_count}"
  log "$msg"

  # Post via dashboard API if available.
  [ -n "$CURL" ] || return 0
  local tok_file="$STORE/.dashboard-token"
  [ -f "$tok_file" ] || return 0
  local tok
  tok=$(cat "$tok_file" 2>/dev/null) || return 0
  # Build JSON via python3 so embedded " in msg cannot produce malformed JSON.
  local payload
  payload=$(python3 -c \
    "import json,sys; m=sys.argv[1]; print(json.dumps({'from':'fleet-supervisor','to':'marveen','content':m}))" \
    "$msg" 2>/dev/null) || payload=''
  [ -n "$payload" ] || return 0
  "$CURL" -sf -X POST "http://127.0.0.1:${DASH_PORT:-3420}/api/messages" \
    -H "Content-Type: application/json" \
    -H "Authorization: Bearer $tok" \
    -d "$payload" >/dev/null 2>&1 \
    || log "fleet-wedge-sweep: alert delivery failed (dashboard may be down)"
}

tick() {
  [ -n "$TMUX_BIN" ] || { log "tmux not on PATH -- cannot supervise"; return; }

  # 0-pre) WAKE-STORM GUARD: reset per-tick fresh-start budget (OPS/96ef336a).
  _init_fresh_start_budget

  # 0) CREDENTIALS -- keep all agents on the single auto-refreshing main token
  reconcile_agent_creds

  # 0b) GUARD-PRESENCE -- restore .guard/guardrail-permission-rules.py if missing
  #     or byte-stale. Session-independent firewall against the fleet-freeze pattern
  #     (OPS-207 / 5344f42b). Must run before any agent launch to ensure hooks fire.
  guard_presence_check

  # 0c) META-SUPERVISOR KEEPER -- cron-independent watchdog-of-the-watchdog.
  #     WSL cron is dead so the */5 meta-supervisor-guard crontab entry never
  #     fires. The keeper is a standalone flock-guarded loop that runs the guard
  #     check; here we relaunch it if absent. Mutual watchdog: the keeper revives
  #     US if we die, we revive the keeper if it dies -- so as long as either is
  #     alive, both are. Card SUPKEEP.
  ensure_keeper

  # 1) DASHBOARD
  settle_check dashboard dash_alive
  if dash_alive; then
    backoff_reset dashboard
    check_dash_wedge   # secondary probe: WEDGED if health OK but /api/agents stalls (OPS-216)
  elif backoff_blocked dashboard; then
    if session_alive "$DASH_SESSION"; then
      log "dashboard: session up but :$DASH_PORT not responding -- relaunching"
      launch_dashboard
    else
      log "dashboard: down -- launching"
      launch_dashboard
    fi
  fi

  # 2) CHANNELS
  if session_alive "$CHAN_SESSION"; then
    backoff_reset channels
    # Pipe-death / wedge recovery for an up-but-deaf channels session is owned by
    # the dashboard's IN-PROCESS channel-monitor while the dashboard is up, and by
    # the standalone scripts/channel-watchdog.sh --loop (ensure_main_channel_watchdog
    # below) when the dashboard is DOWN. The loop self-gates on dashboard liveness
    # (GATE 0), so the two never both act -- no double-respawn / pane churn (the
    # 2026-06-01 churn protection is now intrinsic to the watchdog). The supervisor
    # no longer runs the watchdog inline here (card da737e92): the reboot-persistent
    # loop owns it, so it survives even a supervisor death.
  else
    # A fully-absent channels session is recreated by nobody else (the dashboard
    # monitor respawns an existing pane; it does not recreate a killed session,
    # and there is no systemd unit here to do it). That is our job.
    settle_check channels "session_alive $CHAN_SESSION"
    if backoff_blocked channels; then
      log "channels: session $CHAN_SESSION absent -- launching"
      launch_channels
    fi
  fi

  # 3) DAVE WATCHDOG (loose loop that revives agent-dave)
  ensure_dave_watchdog
  ensure_channel_watchdogs
  # 4) ROLE-AGENT WATCHDOGS (Forge/Gauge/Quill/Scout -- permanent, channel-less)
  ensure_agent_watchdogs
  # 4b) SLEEP-MODE WATCHDOGS (on-demand for eligible channel-less specialists --
  #     gated by store/agent-sleep-mode.enabled; fully inert when absent -- card AGENT-a2b05be5)
  ensure_sleep_agent_watchdogs
  # 5) TELEGRAM MCP-PIPE WATCHDOG (orchestrator pipe recovery -- reboot-persistent)
  ensure_pipe_watchdog
  # 5b) MAIN-AGENT CHANNELS WATCHDOG (coarse net when dashboard down -- reboot-persistent loop, card da737e92)
  ensure_main_channel_watchdog
  # 6) TOKEN-OUTAGE AUTO-ACK WATCHER (usage-limit ack + queue capture/re-dispatch)
  ensure_token_outage_watch
  # 7) HIBIKI TOKEN-FREE DAILY PUSH (throttled; reboot-safe replacement for WSL cron)
  ensure_hibiki_push
  # 7b) TO-DO FRESHNESS HEARTBEAT (hourly; reboot-safe replacement for WSL cron -- card 9ad7334e)
  ensure_freshness_check
  # 7c) AUTH-TOKEN EXPIRY MONITOR (daily; reboot-safe replacement for WSL cron -- cards 1493e3e8 + 540511e1)
  ensure_token_expiry_check
  # 8) MEDIC BREAK-GLASS OPERATOR BOT (token-free recovery bot -- always-on, reboot-persistent)
  ensure_medic_watchdog
  # 9) OLLAMA DAEMON (core embedding backend -- always-on) + LOCAL-OLLAMA HYBRID
  #    AGENTS (marveen-local/claudia-local -- gated by store/ollama-hybrid.enabled)
  ensure_ollama
  ensure_local_agent_watchdogs
  # 10) TAILNET-ONLY DASHBOARD REMOTE ACCESS (tailscaled + serve config reboot-persistence -- gated by store/tailscale-serve.enabled)
  ensure_tailscaled
  # 11) DELIVERY-ABANDONMENT SENTINEL CONSUMER (out-of-band escalation of dropped inter-agent msgs -- gated by store/delivery-sentinel-watch.enabled)
  ensure_delivery_sentinel_watch

  # 12) DELIVERY ACK-OVERDUE CONSUMER (out-of-band escalation of unconfirmed ack_expected msgs -- gated by store/delivery-ack-watch.enabled)
  ensure_delivery_ack_watch
  # 13) IDLE-NUDGE WATCHDOG (obligation-driven resume nudge for stalled agents -- gated by store/idle-nudge-watch.enabled + Thor 845750ad)
  ensure_idle_nudge_watch
  # 14) CLI VERSION WATCH (pane-detector baseline alert on Claude Code upgrade -- card b1739f30)
  ensure_cli_version_watch
  # 15) HOT-CACHE AUTO-REFRESH (regenerate per-agent hot-cache.md from ledger+kanban -- card fedb4b5f Phase 2)
  ensure_hot_cache_refresh
  # 16) N8N INSTANCE (Tier 1 token-offload -- gated by store/n8n.enabled, card 36a4bd06)
  ensure_n8n
  # 16b) N8N GHOST MONITOR (auto-flush active=0 ghost triggers -- card a9e4e35e)
  check_n8n_ghosts
  # 16c) HC-TRANSFORM DRIFT SENTINEL (live n8n node == repo HC_TRANSFORM_NODE_JS -- WELL-027 WS5-a, card 3464410c)
  check_hc_transform_drift
  # 16d) ZEPP FRESHNESS SURFACING (poll /api/health/zepp/freshness, surface alert:true -- WELL-022, card 7e1f6628)
  check_zepp_freshness
  # 16e) INTERVALS HEALTH FETCH (reboot-safe cron replacement; re-pull trailing window every 3h -- card HEALTH-REFETCH)
  check_intervals_health_fetch
  # 16f) INTERVALS HEALTH STALENESS (per-field stuck-sync alert incl. sleep+HRV, daily re-alert -- card HEALTH-REFETCH)
  check_intervals_health_staleness
  # 17) N8N KANBAN BRIDGE (Windows-side n8n -> WSL2 dashboard API forwarder -- card e4d64187)
  ensure_n8n_kanban_bridge
  # 18) FLEET WEDGE SWEEP (~5min interval; OPS/96ef336a): classify all agents,
  #     send one marveen alert if anything is stuck beyond auto-recovery.
  fleet_wedge_sweep
  # 19) CHANNEL-LESS INBOX-WEDGE SCAN (~2min interval; OPS-202 / 74655583):
  #     G5-equivalent for agents without Telegram channels. Detects idle-at-prompt
  #     + overdue inter-agent inbox (channel-monitor G5 covers channel agents only).
  check_channelless_inbox_wedge
  # 20) FORGE ESCALATION QUEUE FLUSH (~2min interval; OPS-227 / f1e2417f):
  #     Forward buffered forge alerts that failed during dashboard downtime.
  #     Only runs when dash_alive() to avoid chicken-egg delivery failure.
  check_forge_escalation_queue
}

# --- main ------------------------------------------------------------------
# Guard the daemon so the file can be `source`d by tests (which only want the
# function + variable definitions above, never the lock + tick loop). When run
# directly, BASH_SOURCE[0] == $0 and the daemon runs as before.
if [ "${BASH_SOURCE[0]}" = "${0}" ]; then
  # Single instance: hold an flock for the lifetime of the process. Dry-run is
  # read-only (no side effects), so it skips the lock and can be run for
  # inspection while the real daemon holds it.
  if [ "$DRY_RUN" -eq 0 ]; then
    exec 9>"$LOCK"
    if ! flock -n 9; then
      echo "another fleet-supervisor is already running (lock $LOCK held)" >&2
      exit 0
    fi
  fi

  [ "$DRY_RUN" -eq 1 ] && log "starting in DRY-RUN mode (no side effects)"

  if [ "$ONCE" -eq 1 ]; then
    tick
    exit 0
  fi

  log "fleet-supervisor up (tick=${TICK_SECONDS}s, main=$MAIN_AGENT_ID)"
  while true; do
    tick
    sleep "$TICK_SECONDS"
  done
fi
