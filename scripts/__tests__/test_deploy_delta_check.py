#!/usr/bin/env python3
"""Hermetic test for scripts/deploy-delta-check.py get_delta_prs().

Proves the squash-merge fix: get_delta_prs must count first-parent commits
(squash OR merge), not only `--merges` commits. The fleet now squash-merges PRs
as single-parent commits on develop (subject like `fix(x): ... (#1149)`), which
are NOT merge commits -- the old `git log --merges` filter returned 0 for them,
so deploy.sh wrongly reported "Delta: 0 PRs" and skipped the build/restart.

Every test builds a throwaway git repo in a temp dir and monkeypatches the
module-level REPO; the live /home/domin/marveen git tree is NEVER touched.

Named test_*.py (not the fleet's usual *.test.py) so pytest can import the
module -- a dashed filename is not a valid Python module name, so pytest cannot
collect scripts/__tests__/*.test.py directly (they run as plain python3 scripts).

Run:
    python3 scripts/__tests__/test_deploy_delta_check.py
    pytest scripts/__tests__/test_deploy_delta_check.py
"""
from __future__ import annotations

import importlib.util
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

_HERE = Path(__file__).resolve().parent
_SCRIPT = _HERE.parent / "deploy-delta-check.py"

_spec = importlib.util.spec_from_file_location("deploy_delta_check", _SCRIPT)
mod = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(mod)


def _git(repo: Path, *args: str, env: dict | None = None) -> str:
    """Run a git command in repo, raising on failure, returning stdout."""
    full_env = dict(os.environ)
    full_env.update(env or {})
    r = subprocess.run(
        ["git", "-C", str(repo), *args],
        capture_output=True,
        text=True,
        env=full_env,
    )
    if r.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} failed: {r.stderr}")
    return r.stdout.strip()


def _build_repo(tmp: Path) -> tuple[Path, str]:
    """Build a repo with: base commit, a squash-style single-parent commit, and a
    real --no-ff merge commit. Returns (repo_path, base_sha).

    Layout on the default branch (first-parent order, newest first):
        HEAD        merge commit  (2 parents)   <- real merge PR
        <sq>        squash commit (1 parent)     <- squash PR  feat(x): thing (#100)
        <base>      base commit                  <- the "deployed tip"
    """
    repo = tmp / "repo"
    repo.mkdir()
    # Headless-deterministic identity for both author and committer.
    ident = {
        "GIT_AUTHOR_NAME": "Test",
        "GIT_AUTHOR_EMAIL": "test@example.com",
        "GIT_COMMITTER_NAME": "Test",
        "GIT_COMMITTER_EMAIL": "test@example.com",
    }
    _git(repo, "init", "-q", "-b", "main")
    _git(repo, "config", "user.email", "test@example.com")
    _git(repo, "config", "user.name", "Test")

    # --- base commit (the deployed tip) ---
    (repo / "base.txt").write_text("base\n")
    _git(repo, "add", "base.txt", env=ident)
    _git(repo, "commit", "-q", "-m", "chore: base", env=ident)
    base_sha = _git(repo, "rev-parse", "HEAD")

    # --- squash-style PR: single-parent commit directly on main ---
    (repo / "squash.txt").write_text("squash\n")
    _git(repo, "add", "squash.txt", env=ident)
    _git(repo, "commit", "-q", "-m", "feat(x): thing (#100)", env=ident)

    # --- real merge PR: branch off, commit, merge --no-ff back ---
    _git(repo, "checkout", "-q", "-b", "feature", env=ident)
    (repo / "feature.txt").write_text("feature\n")
    _git(repo, "add", "feature.txt", env=ident)
    _git(repo, "commit", "-q", "-m", "feat(y): work on feature", env=ident)
    _git(repo, "checkout", "-q", "main", env=ident)
    _git(repo, "merge", "--no-ff", "-m", "Merge PR (#200)", "feature", env=ident)

    return repo, base_sha


class SquashMergeDeltaCount(unittest.TestCase):
    def setUp(self):
        self._tmpdir = tempfile.TemporaryDirectory()
        tmp = Path(self._tmpdir.name)
        self.repo, self.base_sha = _build_repo(tmp)
        self._orig_repo = mod.REPO
        mod.REPO = str(self.repo)

    def tearDown(self):
        mod.REPO = self._orig_repo
        self._tmpdir.cleanup()

    def test_counts_both_squash_and_merge_commits(self):
        """The fix: first-parent counts BOTH the squash PR and the merge PR."""
        prs = mod.get_delta_prs(self.base_sha, "HEAD")
        # 2 deployable changes: the squash commit + the merge commit.
        self.assertGreaterEqual(
            len(prs), 2, f"expected >=2 first-parent deploy commits, got: {prs}"
        )
        joined = "\n".join(prs)
        # The squash PR (single parent) MUST appear -- this is the regression.
        self.assertIn("(#100)", joined, f"squash PR #100 missing from delta: {prs}")
        self.assertIn("(#200)", joined, f"merge PR #200 missing from delta: {prs}")

    def test_regression_old_merges_only_would_miss_the_squash_pr(self):
        """Explicit regression guard: the OLD `git log --merges` implementation
        would have returned ONLY the merge commit (1), silently dropping the
        squash PR -> deploy.sh reports "Delta: 0 PRs" whenever a window contains
        only squash merges. We reproduce the old behaviour here and assert it is
        strictly worse than the new one, proving this test would have FAILED
        before the fix."""
        old_merges = subprocess.run(
            ["git", "-C", str(self.repo), "log", "--merges", "--oneline",
             f"{self.base_sha}..HEAD"],
            capture_output=True,
            text=True,
        ).stdout.strip().splitlines()
        # Old impl saw only the merge commit, NOT the squash PR.
        self.assertEqual(len(old_merges), 1, f"expected 1 merge commit, got: {old_merges}")
        self.assertNotIn("(#100)", "\n".join(old_merges))

        # New impl (the fix) sees strictly more and includes the squash PR.
        new_first_parent = mod.get_delta_prs(self.base_sha, "HEAD")
        self.assertGreater(len(new_first_parent), len(old_merges))
        self.assertIn("(#100)", "\n".join(new_first_parent))

    def test_squash_only_window_is_nonzero(self):
        """A window that contains ONLY a squash commit (no merge) must still
        report a non-zero delta -- the exact live failure mode."""
        # base..squash_commit: the squash commit is HEAD~1 (parent of merge).
        squash_sha = _git(self.repo, "rev-parse", "HEAD^1")
        prs = mod.get_delta_prs(self.base_sha, squash_sha)
        self.assertEqual(len(prs), 1, f"expected exactly the squash commit, got: {prs}")
        self.assertIn("(#100)", "\n".join(prs))


if __name__ == "__main__":
    unittest.main(verbosity=2)
