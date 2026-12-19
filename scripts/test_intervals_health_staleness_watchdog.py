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


# All tracked fields NULL on a day == the WHOLE pull is suspect (genuine sync/cred
# wedge). The sibling gate only treats such a day as stuck-stale; a day with ANY
# populated sibling is a device-side gap, not a sync failure.
_NULL_ALL = {f: None for f in FIELDS}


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
        # WHOLE pull NULL on d-2 (newest finalized day) and d-3 contiguously -> true
        # wedge (no field arrived at all -> sync/cred stuck). Every tracked field must
        # be NULL for the sibling gate to treat the day as pull-suspect.
        rows = [
            (_iso(5), {"steps": 10.0}),
            (_iso(4), {"steps": 20.0}),
            (_iso(3), dict(_NULL_ALL)),
            (_iso(2), dict(_NULL_ALL)),   # newest finalized day, whole pull NULL -> tail
            (_iso(1), dict(_NULL_ALL)),   # yesterday exempt (not finalized)
            (_iso(0), dict(_NULL_ALL)),   # today exempt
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
        # Every tracked field NULL on every day (whole-pull-NULL across the window) ->
        # the entire finalized span is the contiguous tail -> genuine sync failure.
        rows = [(_iso(k), dict(_NULL_ALL)) for k in range(5, -1, -1)]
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

    # --- sibling gate (second leak, card 8b898160) -------------------------
    def test_6_sibling_populated_same_day_device_side_does_not_alert(self):
        # LIVE REPRO 12-19: newest finalized day has sleep_hours=NULL AND hrv=NULL
        # (both sleep-measured) but steps + resting_hr populated -> the pull arrived,
        # the NULLs are device-side (wearable not worn to bed). MUST NOT alert.
        rows = [
            (_iso(5), {}),  # fully populated (sentinel 100.0 for every field)
            (_iso(4), {}),
            (_iso(3), {"sleep_hours": None, "hrv": None,
                       "steps": 13164.0, "resting_hr": 68.0}),
            (_iso(2), {"sleep_hours": None, "hrv": None,   # newest finalized day
                       "steps": 12501.0, "resting_hr": 61.0}),
            (_iso(1), {"sleep_hours": None, "hrv": None}),  # yesterday exempt
            (_iso(0), {"sleep_hours": None, "hrv": None}),  # today exempt
        ]
        self.assertEqual(self._stale(rows), {})

    def test_7_whole_pull_null_tail_still_alerts(self):
        # Adversarial counterpart: a WHOLE-pull-NULL day in the contiguous tail is a
        # genuine sync/cred wedge and MUST still alert for every tracked field.
        rows = [
            (_iso(5), {}),
            (_iso(4), {}),
            (_iso(3), dict(_NULL_ALL)),   # whole pull NULL
            (_iso(2), dict(_NULL_ALL)),   # newest finalized day, whole pull NULL
            (_iso(1), dict(_NULL_ALL)),   # exempt
            (_iso(0), dict(_NULL_ALL)),   # exempt
        ]
        stale = self._stale(rows)
        for f in FIELDS:
            self.assertIn(f, stale)
            self.assertEqual(stale[f], [_iso(3), _iso(2)])

    def test_8_sibling_gate_breaks_tail_older_whole_null_not_flagged(self):
        # Tail newest finalized day is device-side (sibling populated) -> the sibling
        # gate breaks the tail there, so an OLDER whole-pull-NULL day is NOT flagged
        # (it is no longer contiguous with the most-recent finalized day).
        rows = [
            (_iso(5), {}),
            (_iso(4), {}),
            (_iso(3), dict(_NULL_ALL)),   # older whole-pull-NULL
            (_iso(2), {"hrv": None, "steps": 500.0,       # newest finalized: device-side
                       "resting_hr": 60.0, "sleep_hours": 7.0}),
            (_iso(1), dict(_NULL_ALL)),   # exempt
            (_iso(0), dict(_NULL_ALL)),   # exempt
        ]
        # Newest finalized day has siblings -> not pull-suspect -> tail does not even
        # start; the older whole-NULL day is an isolated benign gap. No alert.
        self.assertEqual(self._stale(rows), {})

    # --- interface / regression guards -------------------------------------
    def test_healthy_full_window_empty_dict(self):
        rows = [(_iso(k), {"steps": 1.0}) for k in range(5, -1, -1)]
        self.assertEqual(self._stale(rows), {})

    def test_per_field_independence_whole_pull_null_tail(self):
        # A single-field NULL at the tail with populated siblings is device-side (NOT
        # flagged, see test_6/test_8). Per-field reporting independence still holds for
        # a genuine wedge: here the whole pull is NULL at the tail (d-2,d-3) so every
        # tracked field alerts, while the isolated old hrv NULL at d-5 stays benign.
        rows = [
            (_iso(5), {"hrv": None}),       # isolated OLD hrv gap -> benign
            (_iso(4), {}),                  # fully populated -> breaks any older tail
            (_iso(3), dict(_NULL_ALL)),     # whole pull NULL
            (_iso(2), dict(_NULL_ALL)),     # newest finalized day, whole pull NULL
            (_iso(1), dict(_NULL_ALL)),     # exempt
            (_iso(0), dict(_NULL_ALL)),     # exempt
        ]
        stale = self._stale(rows)
        for f in FIELDS:
            self.assertEqual(stale.get(f), [_iso(3), _iso(2)])


if __name__ == "__main__":
    unittest.main(verbosity=2)
