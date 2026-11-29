#!/bin/bash
# meta-supervisor-keeper.sh -- cron-independent persistent keeper for the
# meta-supervisor-guard (card SUPKEEP).
#
# WHY: meta-supervisor-guard.sh is the watchdog-of-the-watchdog -- if
# fleet-supervisor.sh dies between WSL reboots, the guard relaunches it. The
# guard was designed to run from system cron every 5 minutes:
#   */5 * * * * bash /home/domin/marveen/scripts/meta-supervisor-guard.sh
# BUT WSL cron is DEAD on this box (no running cron daemon) -- the crontab entry
# never fires, so nothing resurrects the supervisor mid-session. systemd --user
# is also unavailable here (no DBUS session bus / XDG_RUNTIME_DIR).
#
# This keeper replaces the dead cron with a tiny flock-guarded loop that runs the
# guard check every KEEPER_INTERVAL seconds. It is launched at WSL boot by
# fleet-boot.sh (via /etc/wsl.conf [boot] command), and -- mutual watchdog --
# relaunched by fleet-supervisor's tick via ensure_keeper(). So as long as
# EITHER the supervisor OR the keeper is alive, it resurrects the other. Both
# die together only on a full WSL restart, which re-runs fleet-boot anyway.
#
# Deliberately dead-simple (no probes, no state, no network) so it (almost)
# never crashes itself -- the whole point is to be more robust than what it
# guards.
#
# Usage:
#   scripts/meta-supervisor-keeper.sh            # daemon: loop forever
#   scripts/meta-supervisor-keeper.sh --once     # single guard check, exit (verify/tests)
#
# Verify: pkill -f "scripts/fleet-supervisor.sh"; wait <= KEEPER_INTERVAL;
#         pgrep -f "scripts/fleet-supervisor.sh" should show a new PID.
set -u

INSTALL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STORE="$INSTALL_DIR/store"
LOCK="$STORE/.meta-supervisor-keeper.lock"
GUARD="$INSTALL_DIR/scripts/meta-supervisor-guard.sh"
LOG="$STORE/meta-supervisor-keeper.log"
KEEPER_INTERVAL="${KEEPER_INTERVAL:-300}"

mkdir -p "$STORE"
log() { echo "$(date '+%Y-%m-%d %H:%M:%S') [keeper] $*" >> "$LOG"; }

# --once: single guard check, exit (manual verification / tests). Skips the lock
# so it can run while the real keeper holds it. 9>&- closes the lock fd for the
# guard child so a relaunched supervisor never inherits the keeper's flock.
if [ "${1:-}" = "--once" ]; then
  bash "$GUARD" 9>&-
  exit 0
fi

# Single instance: hold an flock for the process lifetime (the while loop). A
# second launch (fleet-boot race, or ensure_keeper spawning while we already
# run) is a safe no-op.
exec 9>"$LOCK"
if ! flock -n 9; then
  exit 0
fi

log "keeper up (interval=${KEEPER_INTERVAL}s)"
while true; do
  # 9>&- so the guard (and any supervisor it relaunches) does not inherit the
  # keeper's single-instance lock fd.
  bash "$GUARD" 9>&- || log "guard exited non-zero ($?)"
  sleep "$KEEPER_INTERVAL"
done
