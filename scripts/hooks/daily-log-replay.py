#!/usr/bin/env python3
"""SessionStart hook: inject a compact digest of THIS agent's last few DAILY
LOG entries into a fresh session, so session-start recall survives even when the
loaded MEMORY.md index is truncated (Boss direktíva TG11357, 2026-12-11 -- the
recall must "work from the daily-log files too").

Why this exists (card 9196ab80 / f1672be5): MEMORY.md bloated past the harness
load budget, so only PART of the ranked-memory index reaches a fresh session.
The daily logs are the running episodic record of what the agent actually did on
recent days; surfacing their tails is a deterministic, index-independent recall
path that complements memory-replay.py (ranked warm+shared) and ledger-replay.py
(conversation turns).

Source of truth: the `daily_logs` DB table (same live noa.db the other hooks
read via ledger_lib), NOT the store/daily-log-*.md files. The DB is what the
/api/daily-log route reads and is agent-scoped; the .md files are a secondary
ad-hoc artifact that is not written reliably (the 12-10/12-11 gap). Reading the
DB makes recall robust regardless of whether a given day's .md file was written.

Policy (mirrors memory-replay.py conventions exactly):
  * inject only on `startup` (cold start -- context is empty). resume/clear/
    compact are NOT injected here (same rationale as memory-replay.py).
  * agent_id derived from cwd -> each session sees only ITS OWN logs.
  * deterministic: last N distinct days, each day's entries concatenated
    newest-day-first, oldest-day-last; bounded by a hard char budget.
  * never breaks session start: ANY error -> sys.exit(0) with no output.
  * cross-source continuity-budget claim before emit (fail-open), same as the
    sibling hooks, so the combined SessionStart injection stays bounded.
"""
import json
import os
import sqlite3
import sys
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ledger_lib  # noqa: E402  (reuse agent_id_from_cwd + live-DB resolution)

INJECT_SOURCES = {"startup"}

API = "http://localhost:3420/api"

# How many distinct recent days to surface, and the hard size cap. ~4 chars/token
# (same heuristic the sibling hooks use); ~2000 tokens of digest.
DEFAULT_DAYS = 5
DIGEST_CHAR_BUDGET = 8000
# Per-day excerpt cap so one chatty day cannot crowd out the rest.
PER_DAY_CHAR_LIMIT = 1200

HEADER = (
    "NAPI NAPLÓ FELIDÉZÉS (SessionStart). Az alábbi a legutóbbi napok napi-napló "
    "bejegyzéseinek tömör kivonata (a sajátod), hogy tudd mit csináltál ma / tegnap "
    "/ a napokban -- akkor is ha a MEMORY.md index csak részben töltődött be. "
    "Ezek akkori állapotot tükröznek: ha egy bejegyzés fájlt, kártyát vagy PR-t "
    "nevez meg, ellenőrizd a jelenlegi állapotot mielőtt rá támaszkodsz."
)


def _db_path():
    # Explicit test seam first, else the live noa.db resolved by ledger_lib
    # (which honours LEDGER_DB_PATH / NOA_DB_PATH exactly like the siblings).
    override = os.environ.get("DAILY_LOG_DB_PATH") or os.environ.get("MEMORY_DB_PATH")
    return override if override else ledger_lib.db_path()


def _days():
    v = os.environ.get("DAILY_LOG_REPLAY_DAYS")
    if v:
        try:
            n = int(v)
            if n > 0:
                return n
        except ValueError:
            pass
    return DEFAULT_DAYS


def _token():
    try:
        root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
        with open(os.path.join(root, "store", ".dashboard-token"), "r") as f:
            return f.read().strip()
    except Exception:
        return ""


def _claim_budget(agent_id, chars):
    """Register chars with the cross-source continuity budget accumulator.
    Returns True iff allowed (or if the endpoint is unavailable -- fail-open).
    The budget is a HARDENING layer, not a critical-path gate: any error means
    the hook proceeds as if allowed, so a down dashboard never suppresses recall."""
    token = _token()
    if not token:
        return True
    try:
        data = json.dumps({"source": "daily-log", "chars": chars}).encode()
        req = urllib.request.Request(
            API + "/agent-continuity-budget/%s/claim" % agent_id,
            method="POST",
            data=data,
        )
        req.add_header("Authorization", "Bearer " + token)
        req.add_header("Content-Type", "application/json")
        with urllib.request.urlopen(req, timeout=3) as r:
            res = json.load(r)
            return (res or {}).get("allowed", True)
    except Exception:
        return True


def _recent_days(agent_id, days):
    """The most-recent `days` DISTINCT log dates for this agent, each with all of
    that day's entries concatenated (chronological within the day). Returns a list
    of (date, text) newest-day-first. Empty list if the table/DB is unavailable."""
    con = sqlite3.connect(_db_path(), timeout=10)
    try:
        date_rows = con.execute(
            "SELECT DISTINCT date FROM daily_logs WHERE agent_id=?"
            " ORDER BY date DESC LIMIT ?",
            (str(agent_id), int(days)),
        ).fetchall()
        out = []
        for (d,) in date_rows:
            entries = con.execute(
                "SELECT content FROM daily_logs WHERE agent_id=? AND date=?"
                " ORDER BY created_at ASC, id ASC",
                (str(agent_id), d),
            ).fetchall()
            text = "\n".join((c or "").strip() for (c,) in entries if (c or "").strip())
            if text:
                out.append((d, text))
        return out
    finally:
        con.close()


def _excerpt(text, limit=PER_DAY_CHAR_LIMIT):
    s = (text or "").strip()
    if len(s) <= limit:
        return s
    return s[: limit - 1].rstrip() + "…"


def _format(day_rows):
    """Render newest-day-first, each day as a header + its (truncated) content.
    Bounded by DIGEST_CHAR_BUDGET: whole OLDEST days are dropped first so the
    digest stays within budget regardless of how chatty recent days were."""
    blocks = []
    for d, text in day_rows:
        blocks.append("### %s\n%s" % (d, _excerpt(text)))
    while len(blocks) > 1 and sum(len(b) + 2 for b in blocks) > DIGEST_CHAR_BUDGET:
        blocks.pop()  # drop the oldest (tail) day
    return "\n\n".join(blocks)


def main():
    cwd = None
    source = "startup"
    try:
        payload = json.load(sys.stdin)
        cwd = payload.get("cwd")
        source = payload.get("source") or "startup"
    except Exception:
        pass

    if source not in INJECT_SOURCES:
        sys.exit(0)

    agent_id = ledger_lib.agent_id_from_cwd(cwd)
    try:
        day_rows = _recent_days(agent_id, _days())
    except Exception:
        sys.exit(0)  # daily_logs unavailable -> no-op, never break session start

    if not day_rows:
        sys.exit(0)  # nothing to surface

    digest = _format(day_rows)
    if not digest:
        sys.exit(0)

    inject = HEADER + "\n\n" + digest

    # Cross-source budget: register before emitting so the combined SessionStart
    # injection (memory + ledger + checkpoint + daily-log) stays bounded. Fail-open.
    if agent_id and not _claim_budget(agent_id, len(inject)):
        sys.exit(0)  # combined budget exhausted -- skip to avoid over-injection

    out = {
        "hookSpecificOutput": {
            "hookEventName": "SessionStart",
            "additionalContext": inject,
        }
    }
    print(json.dumps(out, ensure_ascii=False))
    sys.exit(0)


if __name__ == "__main__":
    main()
