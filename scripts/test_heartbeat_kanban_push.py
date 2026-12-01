#!/usr/bin/env python3
"""Offline unit tests for heartbeat-kanban-push.py's PURE classifier.

The script's main() does a live urllib fetch, so the testable core is the pure
classify_cards(cards, ledger, now, stale_days) -> (parked, nudgeable, cooled)
function. These tests prove the nudge-cooldown ledger awareness (card 772c8737):
a card correctly nudged < WINDOW_NUDGE_COOLDOWN_H ago must drop out of the
NUDGEABLE preflight sweep (otherwise the heartbeat false-wakes the orchestrator
every 15 min for 24h), while fail-safe keeps a missing/corrupt ledger on the
BUSY side (nothing falsely silenced).

Run: python3 scripts/test_heartbeat_kanban_push.py
"""
import importlib.util
import os
import sys
import unittest

_HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(_HERE, "autopilot"))
from classify import WINDOW_NUDGE_COOLDOWN_H  # noqa: E402

# Load the hyphenated module by path (cannot `import heartbeat-kanban-push`).
_spec = importlib.util.spec_from_file_location(
    "heartbeat_kanban_push", os.path.join(_HERE, "heartbeat-kanban-push.py")
)
hkp = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(hkp)

NOW = 1_700_000_000.0
DAY = 86400.0
H = 3600.0
STALE = 3.0


def card(id, status="planned", desc="", title="t", age_days=5.0,
         priority="normal", assignee="dave"):
    return {
        "id": id,
        "status": status,
        "description": desc,
        "title": title,
        "updated_at": NOW - age_days * DAY,
        "priority": priority,
        "assignee": assignee,
    }


def ids(rows):
    return {r["full_id"] for r in rows}


class ClassifyCardsTest(unittest.TestCase):
    def test_1_recently_nudged_goes_to_cooled_not_nudgeable(self):
        c = card("aaaaaaaa-1111-2222-3333-444444444444")
        ledger = {c["id"]: NOW - 1 * H}  # nudged 1h ago -> within cooldown
        parked, nudgeable, cooled = hkp.classify_cards([c], ledger, NOW, STALE)
        self.assertIn(c["id"], ids(cooled))
        self.assertNotIn(c["id"], ids(nudgeable))
        self.assertEqual(parked, [])

    def test_2_expired_entry_stays_nudgeable(self):
        c = card("bbbbbbbb-1111-2222-3333-444444444444")
        # Nudged beyond the cooldown window -> re-surfaces.
        ledger = {c["id"]: NOW - (WINDOW_NUDGE_COOLDOWN_H + 1.0) * H}
        parked, nudgeable, cooled = hkp.classify_cards([c], ledger, NOW, STALE)
        self.assertIn(c["id"], ids(nudgeable))
        self.assertNotIn(c["id"], ids(cooled))

    def test_3_never_nudged_stays_nudgeable(self):
        c = card("cccccccc-1111-2222-3333-444444444444")
        parked, nudgeable, cooled = hkp.classify_cards([c], {}, NOW, STALE)
        self.assertIn(c["id"], ids(nudgeable))
        self.assertEqual(cooled, [])

    def test_4_empty_ledger_keeps_all_candidates_nudgeable(self):
        cs = [
            card("d1111111-0000-0000-0000-000000000000"),
            card("d2222222-0000-0000-0000-000000000000"),
            card("d3333333-0000-0000-0000-000000000000"),
        ]
        # Empty {} simulates missing/corrupt ledger (load_nudge_ledger fail-safe).
        parked, nudgeable, cooled = hkp.classify_cards(cs, {}, NOW, STALE)
        self.assertEqual(ids(nudgeable), {c["id"] for c in cs})
        self.assertEqual(cooled, [])

    def test_5_parked_marker_stays_parked_regardless_of_ledger(self):
        c = card("eeeeeeee-1111-2222-3333-444444444444",
                 desc="blocked: awaiting-dominik Boss-GO")
        # Even if the ledger would cool it, a marker card never nudges anyway.
        ledger = {c["id"]: NOW - 1 * H}
        parked, nudgeable, cooled = hkp.classify_cards([c], ledger, NOW, STALE)
        self.assertIn(c["id"], ids(parked))
        self.assertEqual(nudgeable, [])
        self.assertEqual(cooled, [])

    def test_6_cooldown_keys_on_full_id_not_truncated(self):
        # Two cards sharing the first 8 chars but differing beyond position 8.
        cooled_id = "ffffffff-aaaa-0000-0000-000000000000"
        other_id = "ffffffff-bbbb-0000-0000-000000000000"
        c_cooled = card(cooled_id)
        c_other = card(other_id)
        ledger = {cooled_id: NOW - 1 * H}  # only the FULL cooled_id is recorded
        parked, nudgeable, cooled = hkp.classify_cards(
            [c_cooled, c_other], ledger, NOW, STALE
        )
        self.assertIn(cooled_id, ids(cooled))
        self.assertIn(other_id, ids(nudgeable))
        self.assertNotIn(other_id, ids(cooled))

    def test_fresh_card_below_stale_threshold_is_dropped(self):
        c = card("0abcdef0-1111-2222-3333-444444444444", age_days=1.0)
        parked, nudgeable, cooled = hkp.classify_cards([c], {}, NOW, STALE)
        self.assertEqual((parked, nudgeable, cooled), ([], [], []))

    def test_closed_status_is_dropped(self):
        c = card("0abcdef0-1111-2222-3333-555555555555", status="done")
        parked, nudgeable, cooled = hkp.classify_cards([c], {}, NOW, STALE)
        self.assertEqual((parked, nudgeable, cooled), ([], [], []))


if __name__ == "__main__":
    unittest.main(verbosity=2)
