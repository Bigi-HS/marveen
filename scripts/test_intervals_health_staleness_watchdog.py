#!/usr/bin/env python3
"""Tests for intervals-health-staleness-watchdog.py (card 8b898160).

Focus: the contiguous-NULL-tail gate in _stale_fields(). A field must alert ONLY
when its NULL(s) form the contiguous tail of finalized days ending at the most-recent
finalized day (a genuinely wedged sync). An isolated OLD NULL that is followed by a
newer populated finalized day is a benign upstream gap and MUST NOT alert.

Adversarial fixtures (all 5 mandatory):
  1. Isolated old gap + populated newer days  -> MUST NOT alert (the false-positive).
  2. Contiguous NULL tail to yesterday        -> MUST alert (true wedge).
  3. Only today NULL                           -> never alert (finalization window).
  4. All-NULL window                           -> alert.
  5. Field populated yesterday, NULL two days ago, empty day between -> MUST NOT alert.

Runs without the live DB: builds an in-memory sqlite health_data table and injects a
fixed `now`/`today`, exercising the real production _stale_fields() unchanged.
"""
import importlib.util
import os
import sqlite3
import unittest
from datetime import date, datetime, timedelta

_HERE = os.path.dirname(os.path.abspath(__file__))
_SPEC = importlib.util.spec_from_file_location(
    "intervals_health_staleness_watchdog",
    os.path.join(_HERE, "intervals-health-staleness-watchdog.py"),
)
wd = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(wd)

FIELDS = wd.TRACKED_FIELDS  # ('steps', 'sleep_hours', 'resting_hr', 'hrv')


def _make_conn(rows):
    """rows: list of (iso_date, {field: value_or_None}). Missing fields default to a
    populated sentinel so only the field under test carries the NULL pattern."""
    conn = sqlite3.connect(":memory:")
    cols = ', '.join(f"{f} REAL" for f in FIELDS)
    conn.execute(f"CREATE TABLE health_data (date TEXT PRIMARY KEY, {cols})")
    for iso, fieldmap in rows:
        vals = [fieldmap.get(f, 100.0) for f in FIELDS]  # default populated
        placeholders = ', '.join(['?'] * (1 + len(FIELDS)))
        conn.execute(
            f"INSERT INTO health_data (date, {', '.join(FIELDS)}) "
            f"VALUES ({placeholders})",
            [iso, *vals],
        )
    conn.commit()
    return conn


# Anchor: pretend "now" is noon today. With FINALIZATION_HOURS=36, a day is finalized
# once ~36h have passed since its start-of-next-day. At noon today:
#   today      -> never finalized (today+yesterday exempt)
#   yesterday  -> _finalized = start of today; age = 12h  < 36h -> NOT finalized
#   2 days ago -> _finalized = start of yesterday; age = 36h  -> boundary
# So to make "yesterday" a FINALIZED day we anchor `now` late enough. We instead set
# now = today 23:00 so yesterday is 23h finalized (still < 36h, exempt) ... the spec
# calls the most-recent *finalized* day "yesterday" loosely; in clock terms with 36h
# the newest finalized day is 2 days ago. We build fixtures around that real boundary
# and label the newest finalized day as the "tail end".
TODAY = date(2026, 12, 6)
NOW = datetime(2026, 12, 6, 12, 0, 0)


def _iso(delta_days):
    return (TODAY - timedelta(days=delta_days)).isoformat()


class TestContiguousNullTailGate(unittest.TestCase):
    def _stale(self, rows):
        conn = _make_conn(rows)
        try:
            return wd._stale_fields(conn, TODAY, NOW)
        finally:
            conn.close()

    def test_1_isolated_old_gap_populated_newer_does_not_alert(self):
        # steps NULL on an old finalized day (d-5), populated on every newer finalized
        # day (d-4..d-2). The real-world 2026-11-26/27 false positive. MUST NOT alert.
        rows = [
            (_iso(5), {"steps": None}),
            (_iso(4), {"steps": 10.0}),
            (_iso(3), {"steps": 20.0}),
            (_iso(2), {"steps": 30.0}),
            (_iso(1), {"steps": None}),   # yesterday: not finalized, exempt
            (_iso(0), {"steps": None}),   # today: exempt
        ]
        self.assertEqual(self._stale(rows), {})

    def test_2_contiguous_tail_to_most_recent_finalized_alerts(self):
        # steps NULL on d-2 (newest finalized day) and d-3 contiguously -> true wedge.
        rows = [
            (_iso(5), {"steps": 10.0}),
            (_iso(4), {"steps": 20.0}),
            (_iso(3), {"steps": None}),
            (_iso(2), {"steps": None}),   # newest finalized day, NULL -> tail
            (_iso(1), {"steps": None}),   # yesterday exempt (not finalized)
            (_iso(0), {"steps": None}),   # today exempt
        ]
        stale = self._stale(rows)
        self.assertIn("steps", stale)
        self.assertEqual(stale["steps"], [_iso(3), _iso(2)])  # oldest-first

    def test_3_only_today_null_never_alerts(self):
        rows = [
            (_iso(5), {"steps": 10.0}),
            (_iso(4), {"steps": 20.0}),
            (_iso(3), {"steps": 30.0}),
            (_iso(2), {"steps": 40.0}),
            (_iso(1), {"steps": 50.0}),
            (_iso(0), {"steps": None}),   # today only
        ]
        self.assertEqual(self._stale(rows), {})

    def test_4_all_null_window_alerts(self):
        # Every day NULL for steps -> whole finalized span is the contiguous tail.
        rows = [(_iso(k), {"steps": None}) for k in range(5, -1, -1)]
        stale = self._stale(rows)
        self.assertIn("steps", stale)
        # Only finalized days flagged; today+yesterday exempt. Finalized = d-2..d-5.
        self.assertEqual(stale["steps"], [_iso(5), _iso(4), _iso(3), _iso(2)])

    def test_5_populated_recent_null_older_with_gap_between_does_not_alert(self):
        # Newest finalized day (d-2) populated; d-4 NULL with an (empty-row) day d-3
        # between. The populated d-2 proves recovery -> older NULL is benign. No alert.
        rows = [
            (_iso(5), {"steps": 5.0}),
            (_iso(4), {"steps": None}),   # older NULL
            (_iso(3), {"steps": None}),   # "empty day between"
            (_iso(2), {"steps": 60.0}),   # newest finalized day populated
            (_iso(1), {"steps": None}),   # yesterday exempt
            (_iso(0), {"steps": None}),   # today exempt
        ]
        self.assertEqual(self._stale(rows), {})

    # --- interface / regression guards -------------------------------------
    def test_healthy_full_window_empty_dict(self):
        rows = [(_iso(k), {"steps": 1.0}) for k in range(5, -1, -1)]
        self.assertEqual(self._stale(rows), {})

    def test_per_field_independence(self):
        # steps wedged at the tail, hrv isolated old gap. Only steps alerts.
        rows = [
            (_iso(5), {"steps": 10.0, "hrv": None}),
            (_iso(4), {"steps": 20.0, "hrv": 40.0}),
            (_iso(3), {"steps": None, "hrv": 40.0}),
            (_iso(2), {"steps": None, "hrv": 40.0}),  # tail end
            (_iso(1), {"steps": None, "hrv": None}),  # exempt
            (_iso(0), {"steps": None, "hrv": None}),  # exempt
        ]
        stale = self._stale(rows)
        self.assertIn("steps", stale)
        self.assertNotIn("hrv", stale)


if __name__ == "__main__":
    unittest.main(verbosity=2)
