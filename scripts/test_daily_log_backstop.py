#!/usr/bin/env python3
"""Tests for scripts/daily-log-backstop.py.

Run: python3 scripts/test_daily_log_backstop.py
"""
import importlib.util
import os
import sqlite3
import sys
import tempfile
import time
import unittest

_HERE = os.path.dirname(os.path.abspath(__file__))
_SCRIPT = os.path.join(_HERE, "daily-log-backstop.py")


def _load(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


mod = _load(_SCRIPT, "daily_log_backstop")


class TestBackstop(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.db = os.path.join(self.tmp, "noa.db")

    def _count(self, agent, date):
        con = sqlite3.connect(self.db)
        try:
            return con.execute(
                "SELECT COUNT(*) FROM daily_logs WHERE agent_id=? AND date=?",
                (agent, date),
            ).fetchone()[0]
        finally:
            con.close()

    def test_writes_when_empty(self):
        r = mod.write_backstop("marveen", "2026-12-11", db_path=self.db)
        self.assertEqual(r, "written")
        self.assertEqual(self._count("marveen", "2026-12-11"), 1)

    def test_noop_when_entry_exists(self):
        # Seed a real (human/heartbeat) entry first.
        con = sqlite3.connect(self.db)
        con.execute(mod.DAILY_LOGS_SCHEMA)
        con.execute(
            "INSERT INTO daily_logs (agent_id, date, content, created_at) VALUES (?,?,?,?)",
            ("marveen", "2026-12-11", "## 20:00 real sweep", int(time.time())),
        )
        con.commit()
        con.close()
        r = mod.write_backstop("marveen", "2026-12-11", db_path=self.db)
        self.assertEqual(r, "exists")
        self.assertEqual(self._count("marveen", "2026-12-11"), 1)  # no duplicate

    def test_idempotent_double_run(self):
        self.assertEqual(mod.write_backstop("marveen", "2026-12-11", db_path=self.db), "written")
        self.assertEqual(mod.write_backstop("marveen", "2026-12-11", db_path=self.db), "exists")
        self.assertEqual(self._count("marveen", "2026-12-11"), 1)

    def test_per_agent_scope(self):
        mod.write_backstop("marveen", "2026-12-11", db_path=self.db)
        mod.write_backstop("dave", "2026-12-11", db_path=self.db)
        self.assertEqual(self._count("marveen", "2026-12-11"), 1)
        self.assertEqual(self._count("dave", "2026-12-11"), 1)

    def test_content_carries_counts(self):
        # Seed conversation_log activity for the day.
        con = sqlite3.connect(self.db)
        con.execute(mod.DAILY_LOGS_SCHEMA)
        con.execute(
            "CREATE TABLE conversation_log (id INTEGER PRIMARY KEY AUTOINCREMENT,"
            " agent_id TEXT, created_at INTEGER)"
        )
        day = int(time.mktime(time.strptime("2026-12-11 10:00:00", "%Y-%m-%d %H:%M:%S")))
        con.executemany(
            "INSERT INTO conversation_log (agent_id, created_at) VALUES (?,?)",
            [("marveen", day), ("marveen", day + 60), ("marveen", day + 120)],
        )
        con.commit()
        con.close()
        mod.write_backstop("marveen", "2026-12-11", db_path=self.db)
        con = sqlite3.connect(self.db)
        content = con.execute(
            "SELECT content FROM daily_logs WHERE agent_id='marveen' AND date='2026-12-11'"
        ).fetchone()[0]
        con.close()
        self.assertIn("Beszélgetés-forduló ma: 3", content)
        self.assertIn("auto-backstop", content)

    def test_missing_counts_tables_no_raise(self):
        # Only daily_logs exists (no conversation_log / memories) -> n/a, still writes.
        r = mod.write_backstop("marveen", "2026-12-11", db_path=self.db)
        self.assertEqual(r, "written")
        con = sqlite3.connect(self.db)
        content = con.execute("SELECT content FROM daily_logs LIMIT 1").fetchone()[0]
        con.close()
        self.assertIn("n/a", content)

    def test_bad_db_path_returns_error_not_raise(self):
        r = mod.write_backstop("marveen", "2026-12-11", db_path="/nonexistent-dir/x/y.db")
        self.assertEqual(r, "error")


if __name__ == "__main__":
    unittest.main(verbosity=2)
