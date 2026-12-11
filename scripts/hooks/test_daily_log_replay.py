#!/usr/bin/env python3
"""Tests for daily-log-replay.py -- the SessionStart hook that injects a compact
digest of THIS agent's recent daily_logs so recall survives a truncated MEMORY.md.

Run: python3 scripts/hooks/test_daily_log_replay.py

Design mirrors the sibling hook tests (test_continuity_budget_hooks.py):
load the hook module by path, seed a real temp sqlite daily_logs table via the
DAILY_LOG_DB_PATH seam, drive main() through a subprocess for the stdin/stdout
contract, and assert the output JSON + the never-break-session-start invariants.
"""
import importlib.util
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest

_HERE = os.path.dirname(os.path.abspath(__file__))
_HOOK = os.path.join(_HERE, "daily-log-replay.py")


def _load(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    # ledger_lib is importable for real (it is pure stdlib), so no stub needed,
    # but guard against import order surprises in a bare test context.
    spec.loader.exec_module(mod)
    return mod


mod = _load(_HOOK, "daily_log_replay")


def _seed(db_path, rows):
    """rows: list of (agent_id, date, content, created_at)."""
    con = sqlite3.connect(db_path)
    con.execute(
        "CREATE TABLE daily_logs (id INTEGER PRIMARY KEY AUTOINCREMENT,"
        " agent_id TEXT NOT NULL, date TEXT NOT NULL, content TEXT NOT NULL,"
        " created_at INTEGER NOT NULL)"
    )
    con.executemany(
        "INSERT INTO daily_logs (agent_id, date, content, created_at) VALUES (?,?,?,?)",
        rows,
    )
    con.commit()
    con.close()


def _run(db_path, payload, extra_env=None):
    """Drive the hook as the harness does: JSON on stdin, JSON (or empty) on stdout."""
    env = dict(os.environ)
    env["DAILY_LOG_DB_PATH"] = db_path
    # Belt: force agent_id resolution to a known value by pointing cwd at install.
    if extra_env:
        env.update(extra_env)
    p = subprocess.run(
        [sys.executable, _HOOK],
        input=json.dumps(payload).encode(),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=env,
    )
    return p


class TestPure(unittest.TestCase):
    def test_excerpt_under_limit_unchanged(self):
        self.assertEqual(mod._excerpt("hello", 80), "hello")

    def test_excerpt_truncates_with_ellipsis(self):
        out = mod._excerpt("x" * 100, 10)
        self.assertEqual(len(out), 10)
        self.assertTrue(out.endswith("…"))

    def test_format_newest_first(self):
        rows = [("2026-12-11", "late day"), ("2026-12-09", "older day")]
        out = mod._format(rows)
        self.assertLess(out.index("2026-12-11"), out.index("2026-12-09"))
        self.assertIn("### 2026-12-11", out)

    def test_format_drops_oldest_over_budget(self):
        old_budget = mod.DIGEST_CHAR_BUDGET
        try:
            mod.DIGEST_CHAR_BUDGET = 60
            rows = [("2026-12-11", "A" * 40), ("2026-12-10", "B" * 40), ("2026-12-09", "C" * 40)]
            out = mod._format(rows)
            # newest kept, oldest dropped
            self.assertIn("2026-12-11", out)
            self.assertNotIn("2026-12-09", out)
        finally:
            mod.DIGEST_CHAR_BUDGET = old_budget

    def test_days_env_override(self):
        os.environ["DAILY_LOG_REPLAY_DAYS"] = "3"
        try:
            self.assertEqual(mod._days(), 3)
        finally:
            del os.environ["DAILY_LOG_REPLAY_DAYS"]
        self.assertEqual(mod._days(), mod.DEFAULT_DAYS)

    def test_days_env_invalid_falls_back(self):
        for bad in ("0", "-2", "abc", ""):
            os.environ["DAILY_LOG_REPLAY_DAYS"] = bad
            try:
                self.assertEqual(mod._days(), mod.DEFAULT_DAYS)
            finally:
                del os.environ["DAILY_LOG_REPLAY_DAYS"]


class TestIntegration(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.db = os.path.join(self.tmp, "noa.db")

    def _agent_env(self):
        # agent_id_from_cwd returns MAIN_AGENT_ID (default 'marveen') when cwd is
        # outside the install tree; pin it explicitly for determinism.
        return {"MAIN_AGENT_ID": "marveen"}

    def test_startup_injects_digest(self):
        now = int(time.time())
        _seed(self.db, [
            ("marveen", "2026-12-11", "## 20:00 -- sweep: mine=0, parked cards", now),
            ("marveen", "2026-12-09", "## 19:59 -- esti kanban-boost", now - 86400 * 2),
            ("other", "2026-12-11", "SHOULD NOT APPEAR cross-agent leak", now),
        ])
        p = _run(self.db, {"source": "startup", "cwd": "/tmp/elsewhere"}, self._agent_env())
        self.assertEqual(p.returncode, 0)
        out = json.loads(p.stdout.decode())
        ctx = out["hookSpecificOutput"]["additionalContext"]
        self.assertEqual(out["hookSpecificOutput"]["hookEventName"], "SessionStart")
        self.assertIn("2026-12-11", ctx)
        self.assertIn("sweep: mine=0", ctx)
        self.assertNotIn("cross-agent leak", ctx)  # scoped to this agent only
        # newest day appears before older day
        self.assertLess(ctx.index("2026-12-11"), ctx.index("2026-12-09"))

    def test_resume_does_not_inject(self):
        _seed(self.db, [("marveen", "2026-12-11", "x", int(time.time()))])
        p = _run(self.db, {"source": "resume", "cwd": "/tmp/elsewhere"}, self._agent_env())
        self.assertEqual(p.returncode, 0)
        self.assertEqual(p.stdout.decode().strip(), "")

    def test_empty_logs_noop(self):
        _seed(self.db, [])
        p = _run(self.db, {"source": "startup", "cwd": "/tmp/elsewhere"}, self._agent_env())
        self.assertEqual(p.returncode, 0)
        self.assertEqual(p.stdout.decode().strip(), "")

    def test_missing_db_never_breaks(self):
        missing = os.path.join(self.tmp, "does-not-exist.db")
        p = _run(missing, {"source": "startup", "cwd": "/tmp/elsewhere"}, self._agent_env())
        self.assertEqual(p.returncode, 0)  # must not crash session start
        self.assertEqual(p.stdout.decode().strip(), "")

    def test_malformed_stdin_never_breaks(self):
        env = dict(os.environ)
        env["DAILY_LOG_DB_PATH"] = self.db
        _seed(self.db, [("marveen", "2026-12-11", "x", int(time.time()))])
        p = subprocess.run(
            [sys.executable, _HOOK],
            input=b"not json at all",
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env,
        )
        self.assertEqual(p.returncode, 0)

    def test_respects_day_limit(self):
        now = int(time.time())
        rows = [("marveen", "2026-12-%02d" % d, "day %d" % d, now - d) for d in range(1, 12)]
        _seed(self.db, rows)
        p = _run(self.db, {"source": "startup", "cwd": "/tmp/elsewhere"},
                 {**self._agent_env(), "DAILY_LOG_REPLAY_DAYS": "2"})
        out = json.loads(p.stdout.decode())
        ctx = out["hookSpecificOutput"]["additionalContext"]
        # Only the 2 most-recent dates (2026-12-11, 2026-12-10) surface.
        self.assertIn("2026-12-11", ctx)
        self.assertIn("2026-12-10", ctx)
        self.assertNotIn("2026-12-09", ctx)


if __name__ == "__main__":
    unittest.main(verbosity=2)
