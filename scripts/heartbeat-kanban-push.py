#!/usr/bin/env python3
"""Heartbeat KANBAN-PUSH stale-sweep with FULL-description parked-marker guard.

Why this exists: at every heartbeat I kept hand-rolling an ad-hoc query that
either truncated the description (`desc[:N]`) or read title-only, then nudged
cards that carried a legitimate `do-not-nudge / awaiting-dominik / parked`
marker at the END of their description. This recurred 4x (07-19 x2, 07-28,
07-29). See memory heartbeat-stale-nudge-reads-desc-not-just-updatedat.

This helper classifies every open card as PARKED (has a marker anywhere in the
FULL description -> never nudge, only stale-clock reset), COOLED (nudged < 24h
ago per the autopilot nudge-cooldown ledger -> skip this cycle) or NUDGEABLE. It
does NOT auto-send anything -- it prints the classification so the decision to
nudge a specific agent stays with the operator. Never truncate desc; grep whole.

Cooldown awareness (card 772c8737): the autopilot tick (scripts/autopilot/
tick.py) already respects the nudge-cooldown ledger wired live by PR #1164, but
this sibling preflight sweep did not -- so a card correctly nudged < 24h ago
STILL surfaced as NUDGEABLE here, false-waking the orchestrator every heartbeat
for 24h. We REUSE classify.py's load_nudge_ledger + _nudge_cooled rather than
reimplement the cooldown logic. FAIL-SAFE is inherent: a missing/corrupt ledger
-> load_nudge_ledger returns {} -> nothing is cooled -> every candidate stays
NUDGEABLE (BUSY side -- a card we cannot prove we nudged is never falsely silenced).

Usage: python3 scripts/heartbeat-kanban-push.py [stale_days=3]
"""
import sys, os, json, time, re, urllib.request

# Reuse the autopilot cooldown helpers (same store/autopilot-nudge-ledger.json).
# classify.py's _STORE is __file__-relative, so load_nudge_ledger resolves the
# real ledger regardless of our cwd. Do NOT reimplement cooldown logic here.
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "autopilot"))
from classify import load_nudge_ledger, _nudge_cooled

STALE_DAYS = float(sys.argv[1]) if len(sys.argv) > 1 else 3.0
OPEN = {"planned", "in_progress", "waiting"}
# Grep the WHOLE description for any parked/awaiting/blocked marker.
# NOTE: this is the human-readable sweep's broad heuristic (includes TG\d). The
# AUTOPILOT idle-gate uses a DIFFERENT, deliberately narrower regex in
# scripts/autopilot/classify.py (AWAITING_RE) -- it drops TG\d because a bare
# historical TG-reference was false-parking cards -> false-idle (Thor PR#882 FLAG-2).
# Do NOT "re-sync" these two regexes; the divergence is intentional.
PARKED_RE = re.compile(
    r"awaiting|do-?not-?nudge|parked|Boss-?oldali|Boss-?GO|Boss-?BLOCK|boss.?lepes|boss.?decision|"
    r"vak[aá]ci|vakacio.?utan|nyaral[aá]s|visszat[eé]r|OAuth-consent|unblock|TG\d|deploy-gated|"
    r"awaiting-dominik|external.trigger|repro.?block|credential|boss_waiting",
    re.I,
)

def load_token():
    with open("/home/domin/marveen/store/.dashboard-token") as f:
        return f.read().strip()

def fetch_cards(tok):
    req = urllib.request.Request(
        "http://localhost:3420/api/kanban",
        headers={"Authorization": f"Bearer {tok}"},
    )
    data = json.loads(urllib.request.urlopen(req, timeout=10).read().decode())
    return data if isinstance(data, list) else data.get("cards", data.get("data", []))

def classify_cards(cards, ledger, now, stale_days):
    """PURE classifier (no network): bucket already-fetched card dicts into
    (parked, nudgeable, cooled) using the FULL-desc marker grep AND the nudge
    cooldown ledger. A card is a NUDGEABLE candidate iff status in OPEN AND
    age >= stale_days AND no PARKED_RE marker. Of those candidates, one whose
    FULL id was nudged < cooldown ago goes to `cooled` instead. Marker cards go
    to `parked` regardless of the ledger. Each row carries full_id for the
    ledger check and a truncated id[:8] for display only.
    """
    parked, nudgeable, cooled = [], [], []
    for c in cards:
        if c.get("status") not in OPEN:
            continue
        ua = c.get("updated_at") or c.get("created_at") or 0
        try:
            age = (now - float(ua)) / 86400.0
        except (TypeError, ValueError):
            age = 0.0
        if age < stale_days:
            continue
        # Grep title+description together: markers land in either field.
        desc = (c.get("title") or "") + "\n" + (c.get("description") or "")
        who = c.get("assignee") or c.get("owner") or ""
        full_id = c.get("id") or ""
        row = {
            "age": round(age, 1), "status": c.get("status"),
            "priority": c.get("priority"), "full_id": full_id, "id": full_id[:8],
            "assignee": who, "title": (c.get("title") or "")[:55],
            "marker": bool(PARKED_RE.search(desc)),  # FULL desc, never truncated
        }
        if row["marker"]:
            parked.append(row)
        elif _nudge_cooled(full_id, now, ledger):  # FULL id, never id[:8]
            cooled.append(row)
        else:
            nudgeable.append(row)
    parked.sort(key=lambda r: -r["age"])
    nudgeable.sort(key=lambda r: -r["age"])
    cooled.sort(key=lambda r: -r["age"])
    return parked, nudgeable, cooled

def main():
    tok = load_token()
    cards = fetch_cards(tok)
    now = time.time()
    ledger = load_nudge_ledger()  # fail-safe: any problem -> {} -> nothing cooled
    parked, nudgeable, cooled = classify_cards(cards, ledger, now, STALE_DAYS)
    print(f"== STALE >= {STALE_DAYS}d ==  parked(skip)={len(parked)}  "
          f"nudgeable={len(nudgeable)}  cooled(skip)={len(cooled)}\n")
    print("-- NUDGEABLE (no parked-marker in full desc; delegated+stale -> consider poke) --")
    for r in nudgeable:
        print(f'  {r["age"]:5.1f}d {r["status"]:11} {str(r["priority"]):7} {r["id"]} {r["assignee"]:9} {r["title"]}')
    print("\n-- COOLED (nudged <24h ago; skip this cycle) --")
    for r in cooled:
        print(f'  {r["age"]:5.1f}d {r["status"]:11} {str(r["priority"]):7} {r["id"]} {r["assignee"]:9} {r["title"]}')
    print("\n-- PARKED (marker found in full desc; NEVER nudge, clock-reset only) --")
    for r in parked:
        print(f'  {r["age"]:5.1f}d {r["status"]:11} {str(r["priority"]):7} {r["id"]} {r["assignee"]:9} {r["title"]}')

if __name__ == "__main__":
    main()
