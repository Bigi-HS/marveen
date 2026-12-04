#!/usr/bin/env python3
"""Regression tests for heartbeat-preflight nudge-counting (card 83700d61).

BUG: COOLED delegated high/urgent cards were counted as nudgeable because the
inline parser reset its in-section flag only on the PARKED header, not on the
COOLED section (inserted by card 772c8737/#1165 BETWEEN NUDGEABLE and PARKED).
Result: a phantom NUDGE_STALE:n -> VERDICT=ACT false-wake every heartbeat cycle,
fleet-wide. These tests pin count_delegated_nudge_hi so cooled/parked rows are
never counted and only NUDGEABLE delegated high/urgent rows are.

Run: python3 -m scripts.tests.test_preflight_nudge   (from repo root)
  or: python3 scripts/tests/test_preflight_nudge.py
"""
import importlib.util
import os
import unittest

_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
_MOD_PATH = os.path.join(_ROOT, "scripts", "heartbeat-preflight.py")
_spec = importlib.util.spec_from_file_location("heartbeat_preflight", _MOD_PATH)
preflight = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(preflight)
count = preflight.count_delegated_nudge_hi


# Fixture mirrors heartbeat-kanban-push.py real output shape (see card 83700d61
# OBSERVED 2026-12-03): card 4dca6013 (bigben, high) sitting in COOLED.
PUSH_COOLED_HIGH = """\
== STALE >= 3.0d ==  parked(skip)=74  nudgeable=0  cooled(skip)=5

-- NUDGEABLE (no parked-marker in full desc; delegated+stale -> consider poke) --

-- COOLED (nudged <24h ago; skip this cycle) --
    4.2d planned     high    4dca6013 bigben    ENG-DREAM-01: DREAM engine v2 build (BigBen)

-- PARKED (marker found in full desc; NEVER nudge, clock-reset only) --
    8.6d in_progress high    d916ba9d noa       Autopilot-tick wrapper IMPLEMENTACIO
"""

PUSH_NUDGEABLE_HIGH = """\
== STALE >= 3.0d ==  parked(skip)=10  nudgeable=1  cooled(skip)=0

-- NUDGEABLE (no parked-marker in full desc; delegated+stale -> consider poke) --
    5.3d planned     high    0d4cf6eb dave      [WD-CHANNEL] watchdog install

-- COOLED (nudged <24h ago; skip this cycle) --
    4.2d planned     high    4dca6013 bigben    DREAM engine v2 build

-- PARKED (marker found in full desc; NEVER nudge, clock-reset only) --
    8.6d waiting     high    de418a10 noa       Dashboard design-first
"""


class TestCountDelegatedNudgeHi(unittest.TestCase):
    def test_cooled_high_not_counted(self):
        # THE regression: a high/urgent delegated card in COOLED must yield 0.
        self.assertEqual(count(PUSH_COOLED_HIGH), 0)

    def test_nudgeable_high_counted(self):
        # dave high in NUDGEABLE counts; the bigben COOLED one must NOT add to it.
        self.assertEqual(count(PUSH_NUDGEABLE_HIGH), 1)

    def test_parked_high_not_counted(self):
        push = (
            "-- NUDGEABLE (delegated+stale) --\n"
            "-- PARKED (NEVER nudge) --\n"
            "    9.0d waiting     high    aaaaaaaa dave      parked high card\n"
        )
        self.assertEqual(count(push), 0)

    def test_own_card_not_counted(self):
        push = (
            "-- NUDGEABLE (delegated+stale) --\n"
            "    6.0d planned     high    bbbbbbbb marveen   my own high card\n"
        )
        self.assertEqual(count(push), 0)

    def test_low_and_normal_priority_not_counted(self):
        push = (
            "-- NUDGEABLE (delegated+stale) --\n"
            "    6.0d planned     low     cccccccc dave      low card\n"
            "    6.0d planned     normal  dddddddd scout     normal card\n"
        )
        self.assertEqual(count(push), 0)

    def test_urgent_delegated_counted(self):
        push = (
            "-- NUDGEABLE (delegated+stale) --\n"
            "    7.0d planned     urgent  eeeeeeee thor      urgent delegated\n"
        )
        self.assertEqual(count(push), 1)

    def test_multiple_nudgeable_counted(self):
        push = (
            "-- NUDGEABLE (delegated+stale) --\n"
            "    6.0d planned     high    11111111 dave      a\n"
            "    6.0d planned     urgent  22222222 scout     b\n"
            "-- COOLED --\n"
            "    6.0d planned     high    33333333 bigben    c (cooled, skip)\n"
        )
        self.assertEqual(count(push), 2)

    def test_empty_push(self):
        self.assertEqual(count(""), 0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
