#!/usr/bin/env python3
"""Hermetic tests for the intervals.icu health refetch robustness work
(card HEALTH-REFETCH).

Everything runs against a SYNTHETIC temp SQLite DB; the live store/noa.db is NEVER
touched and NO network call is made (the HTTP layer is monkeypatched).

Units under test:

  1. scripts/intervals_health_fetcher.py :: _should_refetch
     The re-fetch decision. Every day INSIDE the trailing WINDOW_DAYS window is
     re-pulled unconditionally (even if a row already exists), because intervals.icu
     enriches a day for 1-2+ days after it first appears. Only a day OLDER than the
     window keeps the skip-existing-row optimization.

  2. scripts/intervals_health_fetcher.py :: run  (end-to-end, HTTP mocked)
     The headline guarantee of the card: a frozen morning-partial past-day row
     (steps=29, hrv NULL, sleep=0) inside the window is OVERWRITTEN by the fuller
     values (steps=2072, hrv=85, sleep 8.5h with stages) on the next run.

  3. scripts/intervals-health-staleness-watchdog.py :: _stale_fields / _should_alert
     The per-field staleness alert. SLEEP and HRV are tracked explicitly. A field
     is stale only when NULL on a day past the ~36h finalization window; the alert
     re-arms once per day (and immediately when the stale set changes). We assert
     the DANGEROUS direction too: today/yesterday still filling in are NOT flagged.

Run:
    python3 scripts/__tests__/intervals-health-robustness.test.py
    pytest  scripts/__tests__/intervals-health-robustness.test.py
"""
from __future__ import annotations

import importlib.util
import json
import os
import sqlite3
import tempfile
import unittest
from datetime import date, datetime, timedelta
from pathlib import Path
from unittest import mock

_HERE = Path(__file__).resolve().parent
_SCRIPTS = _HERE.parent

_FETCHER = _SCRIPTS / "intervals_health_fetcher.py"
_WATCHDOG = _SCRIPTS / "intervals-health-staleness-watchdog.py"


def _load(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


fetcher = _load("intervals_health_fetcher", _FETCHER)
watchdog = _load("intervals_health_staleness_watchdog", _WATCHDOG)


# --- real schema (subset used by these units) --------------------------------
_CREATE = """
CREATE TABLE health_data (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    date            TEXT    NOT NULL UNIQUE,
    source          TEXT    DEFAULT 'intervals-icu',
    steps           INTEGER,
    active_calories INTEGER,
    distance_m      INTEGER,
    sleep_hours     REAL,
    sleep_deep_min  INTEGER,
    sleep_rem_min   INTEGER,
    sleep_light_min INTEGER,
    resting_hr      INTEGER,
    hrv             INTEGER,
    spo2            REAL,
    readiness       INTEGER,
    stress          INTEGER,
    weight_kg       REAL,
    workout_count   INTEGER,
    workouts_json   TEXT,
    fetched_at      INTEGER DEFAULT (unixepoch()),
    raw_wellness    TEXT,
    raw_activities  TEXT
);
"""


def _make_db(path: Path, rows: list[dict]) -> Path:
    conn = sqlite3.connect(path)
    conn.executescript(_CREATE)
    cols = ("date", "steps", "resting_hr", "hrv", "sleep_hours")
    for r in rows:
        conn.execute(
            f"INSERT INTO health_data ({', '.join(cols)}) VALUES (?,?,?,?,?)",
            tuple(r.get(c) for c in cols),
        )
    conn.commit()
    conn.close()
    return path


# --- 1. fetcher refetch decision ---------------------------------------------
class ShouldRefetchTest(unittest.TestCase):
    def setUp(self):
        self.today = date(2026, 11, 28)
        self.win = fetcher.WINDOW_DAYS  # 7

    def test_window_is_a_positive_int(self):
        self.assertIsInstance(fetcher.WINDOW_DAYS, int)
        self.assertGreaterEqual(fetcher.WINDOW_DAYS, 1)

    def test_today_inside_window_always_refetched_even_if_stored(self):
        self.assertTrue(fetcher._should_refetch("2026-11-28", self.today, True))

    def test_past_day_inside_window_refetched_even_if_stored(self):
        # THE card case: a past day with a row already present must still re-pull.
        inside = (self.today - timedelta(days=3)).isoformat()
        self.assertTrue(fetcher._should_refetch(inside, self.today, True))

    def test_oldest_day_inside_window_boundary_refetched(self):
        oldest_in = (self.today - timedelta(days=self.win - 1)).isoformat()
        self.assertTrue(fetcher._should_refetch(oldest_in, self.today, True))

    def test_day_just_outside_window_skipped_if_stored(self):
        outside = (self.today - timedelta(days=self.win)).isoformat()
        self.assertFalse(fetcher._should_refetch(outside, self.today, True))

    def test_day_outside_window_fetched_if_missing(self):
        outside = (self.today - timedelta(days=self.win)).isoformat()
        self.assertTrue(fetcher._should_refetch(outside, self.today, False))

    def test_custom_window_size_respected(self):
        # A day 5 back is inside a window of 7 but outside a window of 3.
        five_back = (self.today - timedelta(days=5)).isoformat()
        self.assertTrue(fetcher._should_refetch(five_back, self.today, True, window_days=7))
        self.assertFalse(fetcher._should_refetch(five_back, self.today, True, window_days=3))


# --- 2. end-to-end: frozen partial past-day row gets overwritten -------------
class TrailingWindowRepullOverwritesPartialTest(unittest.TestCase):
    """Seed a frozen morning-partial row inside the window, run the fetcher with the
    HTTP layer mocked to return the fuller later-synced day, assert replacement."""

    def _run_with_mocked_http(self, db_path: Path, wellness: dict, activities: list):
        orig_db = fetcher.DB_PATH
        orig_wellness = fetcher._fetch_wellness
        orig_activities = fetcher._fetch_activities
        orig_creds = fetcher._load_credentials
        fetcher.DB_PATH = str(db_path)
        fetcher._fetch_wellness = lambda athlete_id, hdrs, d: dict(wellness, date=d)
        fetcher._fetch_activities = lambda athlete_id, hdrs, d: list(activities)
        fetcher._load_credentials = lambda: ("i123", "KEY")
        try:
            # --days 1 keeps the run to today only (deterministic, single upstream call).
            fetcher.run(["--days", "1"])
        finally:
            fetcher.DB_PATH = orig_db
            fetcher._fetch_wellness = orig_wellness
            fetcher._fetch_activities = orig_activities
            fetcher._load_credentials = orig_creds

    def test_frozen_partial_row_replaced_by_fuller_values(self):
        today_iso = date.today().isoformat()
        with tempfile.TemporaryDirectory() as tmp:
            db = _make_db(Path(tmp) / "noa.db", [
                # Frozen morning partial: steps=29 (NON-NULL -> a "complete"
                # heuristic would skip it forever), hrv NULL, sleep 0.
                dict(date=today_iso, steps=29, resting_hr=None, hrv=None, sleep_hours=0.0),
            ])
            # Later-synced full day returned by the (mocked) API.
            full = {
                "steps": 2072, "restingHR": 52, "hrv": 85,
                "sleepSecs": int(8.5 * 3600),
                "sleepDeepSecs": 4800, "sleepRemSecs": 5400, "sleepLightSecs": 20400,
                "activeCalories": 540, "distance": 1600, "spO2": 97.0,
            }
            self._run_with_mocked_http(Path(tmp) / "noa.db", full, [])

            conn = sqlite3.connect(Path(tmp) / "noa.db")
            row = conn.execute(
                "SELECT steps, hrv, resting_hr, sleep_hours, sleep_deep_min, "
                "sleep_rem_min, sleep_light_min FROM health_data WHERE date=?",
                (today_iso,),
            ).fetchone()
            n = conn.execute("SELECT COUNT(*) FROM health_data").fetchone()[0]
            conn.close()

        self.assertEqual(n, 1, "upsert must REPLACE, not duplicate the day")
        steps, hrv, rhr, sleep_h, deep, rem, light = row
        self.assertEqual(steps, 2072, "frozen steps=29 must be overwritten")
        self.assertEqual(hrv, 85, "late HRV must be filled")
        self.assertEqual(rhr, 52)
        self.assertAlmostEqual(sleep_h, 8.5, places=2)
        self.assertEqual(deep, 80)    # 4800s -> 80 min
        self.assertEqual(rem, 90)     # 5400s -> 90 min
        self.assertEqual(light, 340)  # 20400s -> 340 min


# --- 3. staleness watchdog per-field decision --------------------------------
class StaleFieldsTest(unittest.TestCase):
    def _stale(self, rows, today, now):
        self._tmp = tempfile.TemporaryDirectory()
        db = _make_db(Path(self._tmp.name) / "noa.db", rows)
        conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
        self.addCleanup(conn.close)
        self.addCleanup(self._tmp.cleanup)
        return watchdog._stale_fields(conn, today, now)

    def test_tracked_fields_include_sleep_and_hrv(self):
        self.assertIn("sleep_hours", watchdog.TRACKED_FIELDS)
        self.assertIn("hrv", watchdog.TRACKED_FIELDS)
        self.assertIn("steps", watchdog.TRACKED_FIELDS)
        self.assertIn("resting_hr", watchdog.TRACKED_FIELDS)

    def test_old_day_null_sleep_and_hrv_device_side_not_flagged(self):
        # sibling gate (card 8b898160): sleep_hours+hrv NULL but steps+resting_hr
        # populated the SAME day -> the pull arrived, the NULLs are device-side
        # (wearable not worn to bed), NOT a sync/cred wedge -> MUST NOT flag.
        today = date(2026, 11, 28)
        now = datetime(2026, 11, 28, 12, 0)
        rows = [dict(date="2026-11-24", steps=5000, resting_hr=50,
                     hrv=None, sleep_hours=None)]
        self.assertEqual(self._stale(rows, today, now), {})

    def test_old_day_whole_pull_null_flagged_per_field(self):
        # Genuine wedge: EVERY tracked field NULL the same day (whole pull missing) ->
        # flag every tracked field. Per-field reporting independence preserved.
        today = date(2026, 11, 28)
        now = datetime(2026, 11, 28, 12, 0)
        rows = [dict(date="2026-11-24", steps=None, resting_hr=None,
                     hrv=None, sleep_hours=None)]
        stale = self._stale(rows, today, now)
        self.assertEqual(stale.get("hrv"), ["2026-11-24"])
        self.assertEqual(stale.get("sleep_hours"), ["2026-11-24"])
        self.assertEqual(stale.get("steps"), ["2026-11-24"])
        self.assertEqual(stale.get("resting_hr"), ["2026-11-24"])

    def test_today_still_filling_not_flagged(self):
        today = date(2026, 11, 28)
        now = datetime(2026, 11, 28, 12, 0)
        rows = [dict(date="2026-11-28", steps=None, resting_hr=None,
                     hrv=None, sleep_hours=None)]
        self.assertEqual(self._stale(rows, today, now), {})

    def test_yesterday_within_finalization_window_not_flagged(self):
        today = date(2026, 11, 28)
        now = datetime(2026, 11, 28, 6, 0)  # yesterday finalized 6h ago (<36h)
        rows = [dict(date="2026-11-27", steps=None, resting_hr=None,
                     hrv=None, sleep_hours=None)]
        self.assertEqual(self._stale(rows, today, now), {})

    def test_healthy_window_is_silent(self):
        today = date(2026, 11, 28)
        now = datetime(2026, 11, 28, 12, 0)
        rows = [dict(date="2026-11-24", steps=5000, resting_hr=50,
                     hrv=60, sleep_hours=7.5)]
        self.assertEqual(self._stale(rows, today, now), {})

    def test_multiple_days_per_field_ordered_oldest_first(self):
        # Multi-day contiguous WHOLE-pull-NULL tail -> oldest-first per-field list.
        # (A single-field hrv-NULL tail with populated siblings would be device-side
        # and must NOT flag -- see test_old_day_null_sleep_and_hrv_device_side.)
        today = date(2026, 11, 28)
        now = datetime(2026, 11, 28, 12, 0)
        rows = [
            dict(date="2026-11-25", steps=None, resting_hr=None, hrv=None, sleep_hours=None),
            dict(date="2026-11-24", steps=None, resting_hr=None, hrv=None, sleep_hours=None),
        ]
        stale = self._stale(rows, today, now)
        self.assertEqual(stale.get("hrv"), ["2026-11-24", "2026-11-25"])


# --- 4. staleness watchdog daily re-alert cadence ----------------------------
class ShouldAlertCadenceTest(unittest.TestCase):
    def test_alerts_when_no_prior_state(self):
        self.assertTrue(watchdog._should_alert(date(2026, 11, 28), "hrv:2026-11-24", {}))

    def test_suppressed_same_day_same_signature(self):
        state = {"last_alert_date": "2026-11-28", "signature": "hrv:2026-11-24"}
        self.assertFalse(
            watchdog._should_alert(date(2026, 11, 28), "hrv:2026-11-24", state))

    def test_re_alerts_next_day_even_same_signature(self):
        state = {"last_alert_date": "2026-11-28", "signature": "hrv:2026-11-24"}
        self.assertTrue(
            watchdog._should_alert(date(2026, 11, 29), "hrv:2026-11-24", state))

    def test_re_alerts_same_day_when_signature_changes(self):
        state = {"last_alert_date": "2026-11-28", "signature": "hrv:2026-11-24"}
        self.assertTrue(
            watchdog._should_alert(date(2026, 11, 28),
                                   "hrv:2026-11-24;sleep_hours:2026-11-24", state))

    def test_signature_is_stable_regardless_of_dict_order(self):
        a = watchdog._stale_signature({"hrv": ["2026-11-24"], "sleep_hours": ["2026-11-24"]})
        b = watchdog._stale_signature({"sleep_hours": ["2026-11-24"], "hrv": ["2026-11-24"]})
        self.assertEqual(a, b)


# --- 5. inter-agent recipient default is the post-cutover main agent ----------
class MainAgentDefaultTest(unittest.TestCase):
    """Post-cutover the main agent id is `noa`. With MAIN_AGENT_ID unset the watchdog
    must address its inter-agent alert to `noa`, NOT the pre-cutover `marveen` (which
    routes to a dead agent-marveen session and hard-fails at 6h TTL as noise)."""

    def _reload_with_env(self, env: dict) -> object:
        with mock.patch.dict(os.environ, env, clear=False):
            if "MAIN_AGENT_ID" not in env:
                os.environ.pop("MAIN_AGENT_ID", None)
            return _load("intervals_health_staleness_watchdog_reload", _WATCHDOG)

    def test_default_recipient_is_noa_when_env_unset(self):
        mod = self._reload_with_env({})
        self.assertEqual(mod.MAIN_AGENT, "noa")

    def test_env_override_still_honored(self):
        mod = self._reload_with_env({"MAIN_AGENT_ID": "someone-else"})
        self.assertEqual(mod.MAIN_AGENT, "someone-else")


if __name__ == "__main__":
    unittest.main()
