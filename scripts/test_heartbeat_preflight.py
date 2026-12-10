#!/usr/bin/env python3
"""Unit tests for heartbeat-preflight.py fleet_health_reason (card 1153683c AC5).

Covers the threshold-gated FLEET_HEALTH= decision policy across the summary.worst
cases (down/degraded/ok/missing-summary/empty-agents) plus malformed-dict safety.
The pure helper is tested with constructed dicts -- NO live server required.

Run: python3 scripts/test_heartbeat_preflight.py
"""

import importlib.util
import os
import unittest

_HERE = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location(
    "heartbeat_preflight", os.path.join(_HERE, "heartbeat-preflight.py"))
hp = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(hp)


def _health(worst, agents=None, wedged=0, halted=0, muted=0):
    return {
        "ts": 1796600000,
        "agents": agents if agents is not None else [],
        "summary": {"wedged": wedged, "halted": halted,
                    "muted_pipes": muted, "worst": worst},
    }


class WorstDown(unittest.TestCase):
    def test_down_emits_wake_reason(self):
        agents = [
            {"agent": "dave", "alive": True, "wedged": True, "halt": 0, "signals": ["S1"]},
            {"agent": "scout", "alive": True, "wedged": False, "halt": 1, "signals": []},
        ]
        h = _health("down", agents, wedged=1, halted=1)
        reason, line = hp.fleet_health_reason(h)
        self.assertEqual(reason, "FLEET_HEALTH:down")
        # Info line summarizes counts and names the flagged agents.
        self.assertIn("wedged=1", line)
        self.assertIn("halted=1", line)
        self.assertIn("dave", line)
        self.assertIn("S1", line)
        self.assertIn("scout", line)

    def test_down_with_muted_pipes_count(self):
        h = _health("down", muted=3)
        reason, line = hp.fleet_health_reason(h)
        self.assertEqual(reason, "FLEET_HEALTH:down")
        self.assertIn("muted_pipes=3", line)


class WorstDegraded(unittest.TestCase):
    def test_degraded_has_NO_wake_reason(self):
        # DELIBERATE: degraded must not force QUIET->ACT (false-wake anti-pattern).
        h = _health("degraded", wedged=1)
        reason, line = hp.fleet_health_reason(h)
        self.assertIsNone(reason)
        self.assertIn("degraded", line)
        self.assertIn("wedged=1", line)

    def test_degraded_still_lists_flagged_agents(self):
        agents = [{"agent": "hibiki", "wedged": False, "halt": 0, "signals": ["S2"]}]
        h = _health("degraded", agents)
        reason, line = hp.fleet_health_reason(h)
        self.assertIsNone(reason)
        self.assertIn("hibiki", line)
        self.assertIn("S2", line)


class WorstOk(unittest.TestCase):
    def test_ok_no_reason_minimal_line(self):
        h = _health("ok")
        reason, line = hp.fleet_health_reason(h)
        self.assertIsNone(reason)
        self.assertTrue(line.startswith("[fleet] ok"))

    def test_ok_does_not_list_unflagged_agents(self):
        agents = [{"agent": "dave", "wedged": False, "halt": 0, "signals": []}]
        h = _health("ok", agents)
        reason, line = hp.fleet_health_reason(h)
        self.assertIsNone(reason)
        # "ok" line is minimal: counts only, no flagged list.
        self.assertNotIn("flagged", line)


class MissingOrEmpty(unittest.TestCase):
    def test_missing_summary_degrades_to_ok(self):
        reason, line = hp.fleet_health_reason({"ts": 1, "agents": []})
        self.assertIsNone(reason)
        self.assertIn("[fleet]", line)

    def test_empty_dict_degrades_to_ok(self):
        reason, line = hp.fleet_health_reason({})
        self.assertIsNone(reason)
        self.assertIn("[fleet]", line)

    def test_none_summary_worst_degrades_to_ok(self):
        h = {"summary": {"wedged": 0, "halted": 0, "muted_pipes": 0, "worst": None}}
        reason, line = hp.fleet_health_reason(h)
        self.assertIsNone(reason)
        self.assertIn("[fleet] ok", line)

    def test_empty_agents_list_down_still_escalates(self):
        # worst=down with no per-agent detail: still a wake reason, flagged=none.
        h = _health("down", agents=[])
        reason, line = hp.fleet_health_reason(h)
        self.assertEqual(reason, "FLEET_HEALTH:down")
        self.assertIn("none", line)


class MalformedSafety(unittest.TestCase):
    def test_non_dict_input_never_raises(self):
        for bad in (None, [], "x", 42):
            reason, line = hp.fleet_health_reason(bad)
            self.assertIsNone(reason)
            self.assertIn("[fleet]", line)

    def test_unknown_worst_value_is_not_a_wake_reason(self):
        h = _health("weird-state")
        reason, line = hp.fleet_health_reason(h)
        self.assertIsNone(reason)
        self.assertIn("weird-state", line)

    def test_non_dict_agents_entries_are_skipped(self):
        h = _health("down", agents=["garbage", None, {"agent": "x", "wedged": True}])
        reason, line = hp.fleet_health_reason(h)
        self.assertEqual(reason, "FLEET_HEALTH:down")
        self.assertIn("x", line)


if __name__ == "__main__":
    unittest.main(verbosity=2)
