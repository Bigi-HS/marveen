#!/usr/bin/env python3
"""Backstop daily-log writer -- guarantees at least ONE daily_logs entry per day
per agent, so the session-start daily-log recall (scripts/hooks/daily-log-replay.py)
always has material and the "write the napló regularly+silently" rule (CLAUDE.md
"naplók") cannot silently lapse.

WHY (Boss direktíva TG11357, 2026-12-11 + cards 9196ab80 / f1672be5): the only
NoA daily-log writer was the `esti-kanban-boost` heartbeat task, which (1) only
runs when the tmux session is alive AND (2) only appends a log line *when it did
a sweep*. Result: real gaps (no 2026-12-10 / 2026-12-11 entry). A recall path
that reads daily logs is useless if the logs are not written. This script is the
unconditional backstop: idempotent, deterministic, silent (no Telegram).

Behaviour:
  * If an entry for today (local date) already exists for the agent -> NO-OP
    (the human/heartbeat log wins; the backstop only fills real gaps).
  * Else write ONE auto-summary entry derived from the live DB: count of today's
    conversation turns + memory writes, so the day is never blank.

Source of truth: the `daily_logs` DB table (same live noa.db the hooks read),
written directly via sqlite (no server dependency) so the backstop works even if
the dashboard HTTP server is momentarily down. This mirrors appendDailyLog()
(src/noa-memory.ts): INSERT (agent_id, date, content, created_at).

Usage (scheduled task, ~23:50 local, silent):
  python3 scripts/daily-log-backstop.py            # agent = MAIN_AGENT_ID (marveen)
  python3 scripts/daily-log-backstop.py --agent dave
  python3 scripts/daily-log-backstop.py --date 2026-12-11   # explicit date (tests)

Always exits 0 on expected paths; never raises on a routine miss.
"""
import argparse
import os
import sqlite3
import sys
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "hooks"))
import ledger_lib  # noqa: E402  (reuse the live-DB resolver + MAIN_AGENT_ID)

DAILY_LOGS_SCHEMA = """
CREATE TABLE IF NOT EXISTS daily_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id TEXT NOT NULL,
  date TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL
)
"""


def _db_path():
    override = os.environ.get("DAILY_LOG_DB_PATH")
    return override if override else ledger_lib.db_path()


def _today():
    # Local date (Europe/Budapest on the host); matches appendDailyLog's
    # toISOString().slice(0,10) only in UTC, but the agent-facing convention and
    # the kanban-boost log both use LOCAL date -> stay local for consistency.
    return time.strftime("%Y-%m-%d", time.localtime())


def _has_entry(con, agent_id, date):
    row = con.execute(
        "SELECT 1 FROM daily_logs WHERE agent_id=? AND date=? LIMIT 1",
        (str(agent_id), date),
    ).fetchone()
    return row is not None


def _activity_summary(con, agent_id, date):
    """A deterministic one-liner derived from the DB so a backstop entry still
    carries signal: how many conversation turns + memory writes happened today.
    Any missing table -> that count is reported as n/a, never raises."""
    def _count(sql, params):
        try:
            return con.execute(sql, params).fetchone()[0]
        except Exception:
            return None

    day_start = int(time.mktime(time.strptime(date + " 00:00:00", "%Y-%m-%d %H:%M:%S")))
    day_end = day_start + 86400
    turns = _count(
        "SELECT COUNT(*) FROM conversation_log WHERE agent_id=? AND created_at>=? AND created_at<?",
        (str(agent_id), day_start, day_end),
    )
    mems = _count(
        "SELECT COUNT(*) FROM memories WHERE agent_id=? AND created_at>=? AND created_at<?",
        (str(agent_id), day_start, day_end),
    )
    t = "n/a" if turns is None else str(turns)
    m = "n/a" if mems is None else str(mems)
    return (
        "## (auto-backstop) Nap zárása\n"
        "Nincs kézi/heartbeat napló-bejegyzés erre a napra -> automatikus backstop. "
        "Beszélgetés-forduló ma: %s. Memória-írás ma: %s. "
        "(Ez a determinisztikus biztonsági bejegyzes, hogy a napi napló soha ne maradjon ures.)"
        % (t, m)
    )


def write_backstop(agent_id, date, db_path=None):
    """Idempotent: writes exactly one backstop entry iff the day is empty.
    Returns 'exists' | 'written' | 'error'."""
    path = db_path or _db_path()
    try:
        con = sqlite3.connect(path, timeout=10)
    except Exception:
        return "error"
    try:
        con.execute("PRAGMA busy_timeout=10000")
        con.execute(DAILY_LOGS_SCHEMA)
        if _has_entry(con, agent_id, date):
            return "exists"
        content = _activity_summary(con, agent_id, date)
        con.execute(
            "INSERT INTO daily_logs (agent_id, date, content, created_at) VALUES (?,?,?,?)",
            (str(agent_id), date, content, int(time.time())),
        )
        con.commit()
        return "written"
    except Exception:
        return "error"
    finally:
        try:
            con.close()
        except Exception:
            pass


def main(argv=None):
    ap = argparse.ArgumentParser(description="Backstop daily-log writer (idempotent, silent).")
    ap.add_argument("--agent", default=None, help="agent_id (default: MAIN_AGENT_ID)")
    ap.add_argument("--date", default=None, help="YYYY-MM-DD (default: today, local)")
    args = ap.parse_args(argv)

    agent_id = args.agent or ledger_lib.main_agent_id()
    date = args.date or _today()
    result = write_backstop(agent_id, date)
    # Silent by default; a single stdout line for scheduled-task logs / debugging.
    print("daily-log-backstop: agent=%s date=%s -> %s" % (agent_id, date, result))
    return 0


if __name__ == "__main__":
    sys.exit(main())
