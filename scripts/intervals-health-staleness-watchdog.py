#!/usr/bin/env python3
"""Intervals.icu health per-field staleness watchdog (card HEALTH-REFETCH, FIX 3).

The fetcher now re-pulls the whole trailing window every run, so a day that lands
partial gets overwritten once intervals.icu enriches it upstream. This watchdog is
the other half: it catches a day where a field NEVER arrives even after the
finalization window has passed -- i.e. the upstream sync (watch -> intervals.icu)
itself is stuck, which no amount of re-fetching can fix.

Unlike the earlier completeness watchdog, this one alerts PER FIELD and explicitly
includes SLEEP and HRV (not just overall / activity), because those are exactly the
fields that arrive late and silently stay NULL when a sync wedges. Tracked fields:

    steps, sleep_hours, resting_hr, hrv

A field on day `d` is STALE iff:
  * its value is NULL, AND
  * `d` is OLDER than the finalization window (default ~36h) -- today and
    yesterday are still legitimately filling in and are never flagged.

Re-alert cadence: while any field stays stale we re-alert ONCE PER DAY (not every
tick, not once-and-silent), so a genuinely stuck sync keeps nagging until fixed but
does not spam. The last-alert date is persisted in a small state file next to the
DB; a new day (or a change in the stale set) re-arms the alert.

On stale fields: send ONE inter-agent message to the main agent and exit 1.
Otherwise: silent, exit 0. Read-only against noa.db (query_only).
"""
import json
import os
import sqlite3
import sys
import urllib.request
from datetime import date, datetime, timedelta

ROOT       = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB_PATH    = os.path.join(ROOT, 'store/noa.db')
TOKEN_PATH = os.path.join(ROOT, 'store/.dashboard-token')
STATE_PATH = os.path.join(ROOT, 'store/.fleet-supervisor/intervals-health-staleness.state')
MESSAGES_URL = 'http://localhost:3420/api/messages'
MAIN_AGENT = os.environ.get('MAIN_AGENT_ID', 'noa')

# How many days back to inspect (matches the fetcher's trailing window).
LOOKBACK_DAYS = 7
# A day newer than this is STILL FILLING IN (normal upstream latency) and is never
# flagged. 36h means today and yesterday stay exempt until ~36h after the day ends.
FINALIZATION_HOURS = 36

# Per-field staleness, SLEEP and HRV explicitly included (card FIX 3).
TRACKED_FIELDS = ('steps', 'sleep_hours', 'resting_hr', 'hrv')


def _load_token() -> str:
    with open(TOKEN_PATH) as f:
        return f.read().strip()


def _finalized(day: date) -> datetime:
    """A day's data is final at the END of that day; measure age from the start of
    the following day so 'yesterday' is still inside the window until ~36h pass."""
    return datetime(day.year, day.month, day.day) + timedelta(days=1)


def _stale_fields(conn: sqlite3.Connection, today: date, now: datetime,
                  lookback_days: int = LOOKBACK_DAYS,
                  finalization_hours: int = FINALIZATION_HOURS) -> dict[str, list[str]]:
    """Map field -> oldest-first list of ISO days where that field is STUCK-STALE.

    Two gates combine, both required:

    * contiguous-NULL-tail gate: only the contiguous NULL tail of finalized days
      running up to the most-recent finalized day is a candidate. A newer finalized
      day that is populated for the field proves the sync recovered, so every OLDER
      NULL is a benign isolated upstream gap (re-pulling cannot fill a day the watch
      never recorded) and must NOT alert.
    * sibling gate: a per-field NULL on day D counts as stuck-stale ONLY if the WHOLE
      pull for D is suspect, i.e. EVERY tracked field on D is also NULL. If ANY other
      tracked field on the SAME day D is populated, D's pull demonstrably arrived and
      the lone NULL is DEVICE-SIDE (the metric was not recorded that night -- e.g. the
      wearable was not worn to bed, so sleep_hours / hrv stay NULL while steps /
      resting_hr survive) -> NOT a sync/cred failure -> must NOT alert. A day with any
      populated sibling therefore breaks the tail just like a populated-for-the-field
      day would.

    Only a day whose ENTIRE tracked set is NULL counts as a genuine sync/cred wedge.
    Empty dict == everything healthy.
    """
    cutoff = now - timedelta(hours=finalization_hours)
    start  = today - timedelta(days=lookback_days - 1)
    cols = ', '.join(TRACKED_FIELDS)
    cur = conn.cursor()
    cur.execute(
        f"SELECT date, {cols} FROM health_data "
        "WHERE date >= ? AND date <= ? ORDER BY date ASC",
        (start.isoformat(), today.isoformat()),
    )
    # Collect only FINALIZED rows (past the finalization window), oldest-first.
    finalized_rows: list[tuple[str, tuple]] = []
    for row in cur.fetchall():
        d = row[0]
        try:
            day = date.fromisoformat(d)
        except (ValueError, TypeError):
            continue
        if _finalized(day) > cutoff:
            continue  # still inside the finalization window -> normal, not stale
        finalized_rows.append((d, row[1:]))

    stale: dict[str, list[str]] = {}
    # Per field, walk finalized days NEWEST-first: flag NULLs only while we are still
    # in the contiguous tail of WHOLE-PULL-NULL days. The tail breaks at the first
    # finalized day whose pull arrived -- either the field itself is populated, OR a
    # SIBLING tracked field on the same day is populated (device-side NULL, not a sync
    # wedge). Every OLDER NULL beyond that break is a benign isolated gap.
    for fi, field in enumerate(TRACKED_FIELDS):
        tail_days: list[str] = []
        for d, values in reversed(finalized_rows):
            if values[fi] is not None:
                break  # field populated -> older NULLs are benign gaps
            if any(v is not None for v in values):
                break  # sibling populated -> pull arrived, NULL is device-side, not a wedge
            tail_days.append(d)  # whole pull NULL -> genuine sync/cred wedge
        if tail_days:
            stale[field] = list(reversed(tail_days))  # oldest-first, as before
    return stale


def _stale_signature(stale: dict[str, list[str]]) -> str:
    """Stable string identifying WHICH field/day pairs are stale, so a change in the
    stale set re-arms the daily alert even within the same day."""
    return ';'.join(f"{f}:{','.join(stale[f])}" for f in sorted(stale))


def _read_state() -> dict:
    try:
        with open(STATE_PATH) as f:
            return json.load(f)
    except (FileNotFoundError, ValueError, OSError):
        return {}


def _write_state(today: date, signature: str) -> None:
    os.makedirs(os.path.dirname(STATE_PATH), exist_ok=True)
    tmp = STATE_PATH + '.tmp'
    with open(tmp, 'w') as f:
        json.dump({"last_alert_date": today.isoformat(), "signature": signature}, f)
    os.replace(tmp, STATE_PATH)


def _should_alert(today: date, signature: str, state: dict) -> bool:
    """Re-alert once per day while stale; also re-alert immediately if the set of
    stale field/day pairs changed (a new stuck field is worth a fresh ping)."""
    if state.get('last_alert_date') != today.isoformat():
        return True
    return state.get('signature') != signature


def _format_alert(stale: dict[str, list[str]]) -> str:
    lines = [
        "ALERT: intervals.icu health sync has STALE per-field gaps "
        "(fields NULL past the ~36h finalization window -- the fetcher re-pulls the "
        "whole trailing window every run, so a gap this old means the upstream sync "
        "is stuck, not a fetch miss):"
    ]
    for field in TRACKED_FIELDS:
        if field in stale:
            lines.append(f"  - {field}: {', '.join(stale[field])}")
    lines.append(
        "Check the tracker sync + store/.intervals-config credentials. "
        "Re-alerts once per day while any field stays stale."
    )
    return "\n".join(lines)


def _alert_main(stale: dict[str, list[str]]) -> None:
    token = _load_token()
    payload = json.dumps({
        "from": MAIN_AGENT,
        "to": MAIN_AGENT,
        "content": _format_alert(stale),
    }).encode()
    req = urllib.request.Request(
        MESSAGES_URL,
        data=payload,
        headers={"Content-Type": "application/json",
                 "Authorization": f"Bearer {token}"},
        method="POST",
    )
    urllib.request.urlopen(req, timeout=5)


def main() -> None:
    if not os.path.exists(DB_PATH):
        sys.exit(0)  # no DB -> nothing to watch; do not alarm on infra absence
    conn = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True)
    try:
        conn.execute("PRAGMA query_only=ON")
        stale = _stale_fields(conn, date.today(), datetime.now())
    finally:
        conn.close()

    if not stale:
        sys.exit(0)  # silent healthy path

    today = date.today()
    signature = _stale_signature(stale)
    state = _read_state()
    if not _should_alert(today, signature, state):
        # Already alerted for this stale set today -> stay quiet until tomorrow.
        print(f"STALE (already alerted today): {signature}")
        sys.exit(1)

    try:
        _alert_main(stale)
        _write_state(today, signature)
    except Exception as e:  # noqa: BLE001 -- best-effort alert; still signal stale
        print(f"WARNING: could not send staleness alert: {e}", file=sys.stderr)
    fields = ', '.join(f"{f}({len(stale[f])}d)" for f in TRACKED_FIELDS if f in stale)
    print(f"STALE: intervals.icu per-field gaps -> {fields}")
    sys.exit(1)


if __name__ == "__main__":
    main()
