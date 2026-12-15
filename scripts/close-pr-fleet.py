#!/usr/bin/env python3
"""close-pr-fleet.py -- Close a GitHub PR via the fleet /api/github/pr/close endpoint.

Companion to open-pr-fleet.py. Enables token-bound re-open recovery (card 58f79330):
close a mis-authored PR so the real author can re-open the same head branch with
their own token (which records recorded_author correctly so MG-SEC7 author-recusal
fires). Close-only, GATE_REPO-pinned, identity-logged.

Usage:
  python3 scripts/close-pr-fleet.py \\
    --token-file agents/dave/.genesis-token \\
    --pr 1183

Optional:
  --dashboard http://127.0.0.1:3420

Exit 0 and prints the closed PR state on success. Exit 1 with message on failure.
"""
import argparse
import json
import sys
import urllib.error
import urllib.request

DASHBOARD_URL = 'http://127.0.0.1:3420'


def read_agent_token(token_file: str) -> str:
    """Read the raw agent token from the genesis-token file (first line only)."""
    try:
        first_line = open(token_file).readline().strip()
    except OSError as exc:
        sys.exit(f'close-pr-fleet: cannot read token file {token_file}: {exc}')
    if not first_line:
        sys.exit(f'close-pr-fleet: token file {token_file} is empty or first line blank')
    return first_line


def close_pr(token: str, pr: int, dashboard: str = DASHBOARD_URL) -> dict:
    """POST /api/github/pr/close and return the parsed response dict."""
    payload = {'pr_number': pr}
    req = urllib.request.Request(
        f'{dashboard}/api/github/pr/close',
        data=json.dumps(payload).encode(),
        headers={
            'Content-Type': 'application/json',
            'Authorization': f'Bearer {token}',
        },
        method='POST',
    )
    try:
        r = urllib.request.urlopen(req, timeout=15)
        return json.loads(r.read())
    except urllib.error.HTTPError as exc:
        body_text = exc.read().decode()[:300]
        sys.exit(f'close-pr-fleet: HTTP {exc.code} from fleet API: {body_text}')
    except Exception as exc:
        sys.exit(f'close-pr-fleet: request failed: {exc}')


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--token-file', required=True, help='Path to .genesis-token file')
    parser.add_argument('--pr', required=True, type=int, help='PR number to close')
    parser.add_argument('--dashboard', default=DASHBOARD_URL, help='Dashboard base URL')
    args = parser.parse_args()

    token = read_agent_token(args.token_file)
    result = close_pr(token, pr=args.pr, dashboard=args.dashboard)

    print(f"closed PR #{result.get('number', args.pr)}: state={result.get('state', 'unknown')}")


if __name__ == '__main__':
    main()
