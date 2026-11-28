#!/usr/bin/env python3
"""Source-audit for the de-brand STAGE-3 shell/hook fallback flip (card 0242885a).

Context: the marveen->noa cutover flipped the node/TS fallback default
(config.ts MAIN_AGENT_ID ?? 'noa') but left the bash launch/recovery scripts at
`${MAIN_AGENT_ID:-marveen}`. With MAIN_AGENT_ID unset the launcher named the
orchestrator channel session `marveen-channels` while the deployed node code
looked for `noa-channels` -> every auto-heal path failed silently (2026-11-28
Telegram-pipe wedge). This guard asserts the two fallback sites are aligned:
no `:-marveen` fallback survives anywhere under scripts/, and deploy.sh resolves
the dashboard session name from MAIN_AGENT_ID instead of a hardcoded literal.

Run: python3 scripts/__tests__/debrand-stage3-shell-fallbacks.test.py
"""
import re
import subprocess
import sys
import unittest
from pathlib import Path

_HERE = Path(__file__).resolve().parent
_ROOT = _HERE.parent.parent          # repo root
_SCRIPTS = _HERE.parent              # scripts/
_DEPLOY = _SCRIPTS / "deploy.sh"

# This test file legitimately NAMES the `:-marveen` pattern in prose; exclude it
# (and the tmux-anchor lint's fixture strings, which use `-t marveen`, not the
# `:-marveen` fallback form, so they never match anyway).
_SELF = _HERE / "debrand-stage3-shell-fallbacks.test.py"

# The `:-marveen` bash default-expansion fallback. Routing-critical: PRESERVE
# forms (`/home/domin/marveen` paths, `marveen-channels` prose) do NOT match.
_FALLBACK_RE = re.compile(r":-marveen\b")


def _tracked_shell_files():
    """git-tracked *.sh / hook files under scripts/, excluding this test."""
    out = subprocess.check_output(
        ["git", "-C", str(_ROOT), "ls-files", "scripts/"], text=True
    )
    files = []
    for rel in out.splitlines():
        p = _ROOT / rel
        if p == _SELF:
            continue
        if p.suffix in (".sh", "") or "hooks/" in rel:
            if p.is_file():
                files.append(p)
    return files


class ShellFallbackAudit(unittest.TestCase):
    def test_no_marveen_fallback_survives(self):
        offenders = []
        for p in _tracked_shell_files():
            try:
                text = p.read_text(errors="ignore")
            except Exception:
                continue
            for i, line in enumerate(text.splitlines(), 1):
                if _FALLBACK_RE.search(line):
                    offenders.append(f"{p.relative_to(_ROOT)}:{i}: {line.strip()}")
        self.assertEqual(
            offenders,
            [],
            "stale `:-marveen` fallback(s) must flip to `:-noa`:\n"
            + "\n".join(offenders),
        )


class DeployDashboardSession(unittest.TestCase):
    def setUp(self):
        self.text = _DEPLOY.read_text()

    def test_main_agent_id_resolved_with_noa_fallback(self):
        # deploy.sh must resolve MAIN_AGENT_ID (env -> .env -> noa) so the
        # dashboard session name tracks the live identity.
        self.assertIn(
            '${MAIN_AGENT_ID:-noa}',
            self.text,
            "deploy.sh must resolve MAIN_AGENT_ID with a :-noa fallback",
        )

    def test_dashboard_session_not_hardcoded_marveen(self):
        # The step-8 restart must NOT name the session with a literal `marveen`;
        # fleet-supervisor computes DASH_SESSION=$MAIN_AGENT_ID and a mismatch
        # spawns a duplicate node on :3420.
        self.assertNotRegex(
            self.text,
            r"new-session -d -s marveen\b",
            "deploy.sh dashboard new-session must use \"$MAIN_AGENT_ID\", not literal marveen",
        )
        self.assertNotIn(
            'kill-session -t "=marveen"',
            self.text,
            "deploy.sh dashboard kill-session must use \"=$MAIN_AGENT_ID\"",
        )

    def test_channel_health_gate_uses_main_agent_id(self):
        # The channel_healthy wait queries the agents table for the orchestrator
        # agent_id; a hardcoded "marveen" prints marveen-not-found post-cutover.
        self.assertNotRegex(
            self.text,
            r'agent_id"\)\s*==\s*"marveen"',
            "deploy.sh channel_healthy gate must match $MAIN_AGENT_ID, not literal marveen",
        )


class SessionPrefixGuardDefault(unittest.TestCase):
    def test_default_main_agent_id_is_noa(self):
        # The tmux session-prefix guard's own fallback identity must match the
        # live id, else it mis-measures a renamed fleet.
        text = (_SCRIPTS / "session_prefix_guard.py").read_text()
        self.assertNotRegex(
            text,
            r"DEFAULT_MAIN_AGENT_ID\s*=\s*'marveen'",
            "session_prefix_guard.py DEFAULT_MAIN_AGENT_ID must be 'noa'",
        )
        self.assertIn("DEFAULT_MAIN_AGENT_ID = 'noa'", text)


if __name__ == "__main__":
    unittest.main(verbosity=2)
