#!/usr/bin/env python3
"""Probe the orchestrator's channel-monitor health for deploy.sh Step 10.

Reads GET /api/agents/health (the live AgentHealth[] array from
src/web/agent-health.ts, type AgentHealthFacts / AgentChannelState), finds the
orchestrator record by `name`, and prints a channel-healthy presence string:

  "true"  / "false"  -> the endpoint answered and we located the record;
                        the shell gate treats either as "poller responsive".
  <sentinel>          -> non-boolean (record not found, or request error);
                        the shell gate leaves pipe_ok=0.

Why this exists: the inline heredoc in deploy.sh matched the record on the
DEAD `agent_id` field and printed the DEAD `channel_healthy` field. The current
shape carries neither -- the record key is `name`, and channel health lives in
`channel.{intentionallyEnabled,hasToken}`. The stale probe always fell through
to the not-found/"?" sentinel, so Step 10 raised a false WARN even when the
channel pipe was healthy. Factoring the parse into this helper keeps deploy.sh
behavior identical while making the logic unit-testable (scripts/__tests__/
deploy-channel-probe.test.sh pipes mock payloads through --stdin).

Usage (prod, from deploy.sh):
    python3 scripts/deploy-channel-probe.py <agent-name> [url]
    # token read from $TOKEN_FILE

Usage (test):
    echo '<json>' | python3 scripts/deploy-channel-probe.py <agent-name> --stdin
"""
import json
import os
import sys
import urllib.request


def channel_presence(payload, agent_name):
    """Pure parse: map a /api/agents/health payload -> presence string.

    Returns "true"/"false" when the named record exists (derived from the
    channel sub-object), else a non-boolean not-found sentinel.
    """
    agents = payload if isinstance(payload, list) else payload.get("agents", [])
    orch = next((a for a in agents if a.get("name") == agent_name), None)
    if orch is None:
        return f"{agent_name}-not-found"
    channel = orch.get("channel", {}) or {}
    healthy = bool(channel.get("intentionallyEnabled") and channel.get("hasToken"))
    return str(healthy).lower()


def _load_token():
    token_file = os.environ.get("TOKEN_FILE")
    if not token_file:
        print("err: TOKEN_FILE not set", flush=True)
        sys.exit(0)
    with open(token_file) as f:
        return f.read().strip()


def main():
    args = [a for a in sys.argv[1:]]
    use_stdin = "--stdin" in args
    args = [a for a in args if a != "--stdin"]
    agent_name = args[0] if args else ""
    url = args[1] if len(args) > 1 else "http://localhost:3420/api/agents/health"

    if use_stdin:
        payload = json.load(sys.stdin)
        print(channel_presence(payload, agent_name))
        return

    req = urllib.request.Request(
        url, headers={"Authorization": f"Bearer {_load_token()}"}
    )
    try:
        with urllib.request.urlopen(req, timeout=5) as r:
            payload = json.loads(r.read().decode())
    except Exception as e:  # noqa: BLE001 -- probe must print a sentinel, never crash
        print(f"err: {e}")
        return
    print(channel_presence(payload, agent_name))


if __name__ == "__main__":
    main()
