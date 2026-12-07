#!/usr/bin/env python3
"""Offline unit tests for the autopilot IDLE-GATE classifier.

Falsifying tests on the DANGEROUS side (lesson-isolation-gate-enforcement...):
the risky failure is a FALSE idle (agent goes silent while work waits), so most
tests assert that work is NOT hidden. Run: python3 scripts/autopilot/test_classify.py
"""
import os
import sys
import tempfile
import time

from classify import classify, _fail_safe, is_frozen, parse_keep_list, _read_freeze_state, _canon

NOW = 1_700_000_000.0
H = 3600.0


def card(id, status="planned", assignee="", desc="", age_h=0.0, priority="normal", title="t",
         boss_waiting=0):
    return {"id": id, "status": status, "assignee": assignee, "description": desc,
            "last_moved": NOW - age_h * H, "priority": priority, "title": title,
            "boss_waiting": boss_waiting}


def check(name, cond):
    print(("PASS " if cond else "FAIL ") + name)
    return cond


def main():
    ok = True

    # 1. Empty board -> idle_ok true.
    r = classify([], "dave", NOW)
    ok &= check("empty board -> idle", r["idle_ok"] is True)

    # 2. An agent's own fresh open card -> BUSY, listed in MINE.
    r = classify([card("c1", assignee="dave", age_h=1)], "dave", NOW)
    ok &= check("own card -> busy", r["idle_ok"] is False and r["counts"]["mine"] == 1)

    # 3. Own card with a FRESH awaiting marker (age<48h) -> PARKED, idle.
    r = classify([card("c2", assignee="dave", desc="awaiting-dominik", age_h=10)], "dave", NOW)
    ok &= check("fresh awaiting -> parked+idle", r["idle_ok"] is True and r["counts"]["parked"] == 1)

    # 4. CRIT (FI-01): own card with a STALE awaiting marker (age>48h) -> NUDGEABLE?
    #    For an owner, a stale marker means the card is actionable again -> MINE, NOT idle.
    r = classify([card("c3", assignee="dave", desc="awaiting-dominik", age_h=60)], "dave", NOW)
    ok &= check("stale awaiting (own) -> busy, marker expired",
                r["idle_ok"] is False and r["counts"]["mine"] == 1)

    # 5. repro-blocked marker parks for 72h, not 48h.
    r = classify([card("c4", assignee="dave", desc="repro-blocked: needs phone", age_h=60)], "dave", NOW)
    ok &= check("repro-blocked fresh at 60h -> parked", r["idle_ok"] is True)
    r = classify([card("c4", assignee="dave", desc="repro-blocked: needs phone", age_h=80)], "dave", NOW)
    ok &= check("repro-blocked stale at 80h -> busy", r["idle_ok"] is False)

    # 6. Orchestrator sees a peer-owned STALE card as NUDGEABLE (>24h).
    r = classify([card("c5", assignee="hibiki", age_h=48)], "marveen", NOW)
    ok &= check("orch: stale peer card -> nudgeable", r["counts"]["nudgeable"] == 1 and not r["idle_ok"])

    # 7. Orchestrator: peer-owned FRESH card (<24h) -> parked, idle.
    r = classify([card("c6", assignee="hibiki", age_h=5)], "marveen", NOW)
    ok &= check("orch: fresh peer card -> parked+idle", r["idle_ok"] is True)

    # 8. Non-orchestrator does NOT pick up peer-owned cards at all.
    r = classify([card("c7", assignee="hibiki", age_h=100)], "dave", NOW)
    ok &= check("non-orch ignores peer cards -> idle", r["idle_ok"] is True)

    # 9. Orchestrator adopts an unassigned STALE card as nudgeable.
    r = classify([card("c8", assignee="", age_h=100)], "marveen", NOW)
    ok &= check("orch: unassigned stale -> nudgeable", r["counts"]["nudgeable"] == 1 and not r["idle_ok"])

    # 10. Closed cards never count.
    r = classify([card("c9", status="done", assignee="dave", age_h=1)], "dave", NOW)
    ok &= check("done card ignored -> idle", r["idle_ok"] is True)

    # 11. INV2 fail-safe: error envelope is never idle.
    fs = _fail_safe("dave", "boom")
    ok &= check("fail-safe -> never idle", fs["idle_ok"] is False and fs["error"] == "boom")

    # 12. Unparseable timestamp with a marker must NOT hide the card (age=huge -> expired).
    c = card("c10", assignee="dave", desc="awaiting-dominik")
    c["last_moved"] = "not-a-number"
    c.pop("updated_at", None)
    r = classify([c], "dave", NOW)
    ok &= check("bad timestamp + marker -> treated ancient -> busy", r["idle_ok"] is False)

    # 13. FLAG-2 (Thor PR#882): a bare TG-reference must NOT park a card (false-idle).
    r = classify([card("c11", assignee="dave", desc="TG9452 alapjan kesz", age_h=1)], "dave", NOW)
    ok &= check("bare TG-ref -> NOT parked -> busy", r["idle_ok"] is False and r["counts"]["mine"] == 1)

    # 14. FLAG-3: a deliberate 'nyaral' awaiting-phrase DOES park (documents intended match).
    r = classify([card("c12", assignee="dave", desc="Dr. Stone nyaral, visszateres utan", age_h=1)], "dave", NOW)
    ok &= check("nyaral phrase -> parked (intended)", r["idle_ok"] is True and r["counts"]["parked"] == 1)

    # --- Piece 5 (card f4921a38): planning-freeze awareness (NoA option A) ---
    # A frozen agent goes idle_ok=True even with its own fresh open card; the TG\d
    # drop + sec3 marker-expiry stay untouched (orthogonal new capability, not a revert).

    # 15. Frozen agent with a live own card -> idle (frozen short-circuit), frozen=True.
    r = classify([card("f1", assignee="dave", age_h=1)], "dave", NOW, frozen=True)
    ok &= check("frozen agent -> idle despite own card",
                r["idle_ok"] is True and r.get("frozen") is True
                and r["counts"]["mine"] == 0)

    # 16. Not frozen (default) still drives the same card -> busy, frozen=False.
    r = classify([card("f1", assignee="dave", age_h=1)], "dave", NOW)
    ok &= check("not frozen -> busy, frozen flag present+false",
                r["idle_ok"] is False and r.get("frozen") is False)

    # 17. is_frozen pure predicate mirrors the server freeze contract.
    keep = {"claudia", "hibiki"}
    ok &= check("is_frozen: enabled + not in keep -> True", is_frozen(True, keep, "dave") is True)
    ok &= check("is_frozen: enabled + in keep -> False", is_frozen(True, keep, "hibiki") is False)
    ok &= check("is_frozen: disabled -> False", is_frozen(False, keep, "dave") is False)

    # 17b. is_frozen canonicalizes BOTH sides (card a89b744f, #1184 follow-up):
    #      a keep-list naming one spelling of the main agent must exempt the other.
    ok &= check("is_frozen: keep lists 'noa' -> 'marveen' run NOT frozen",
                is_frozen(True, {"noa"}, "marveen") is False)
    ok &= check("is_frozen: keep lists 'marveen' -> 'noa' run NOT frozen",
                is_frozen(True, {"marveen"}, "noa") is False)
    ok &= check("is_frozen: keep lists 'noa' -> peer 'dave' still frozen",
                is_frozen(True, {"noa"}, "dave") is True)

    # 18. parse_keep_list mirrors the shell/server parser (comments + blanks dropped,
    #     first token taken, empty-after-filter -> DEFAULT_KEEP).
    ok &= check("parse_keep_list: ids parsed",
                parse_keep_list("claudia\n# note\n\nhibiki extra") == {"claudia", "hibiki"})
    ok &= check("parse_keep_list: None -> default", parse_keep_list(None) == {"claudia", "hibiki"})
    ok &= check("parse_keep_list: all-comments -> default",
                parse_keep_list("# only comments\n") == {"claudia", "hibiki"})

    # 19. _read_freeze_state: fail-safe direction is NOT frozen (keep driving) when
    #     uncertain -- the dangerous direction for this module is a FALSE idle.
    with tempfile.TemporaryDirectory() as d:
        flag = os.path.join(d, "planning-freeze.enabled")
        keepf = os.path.join(d, "planning-freeze-keep.txt")
        # flag absent -> never frozen.
        ok &= check("freeze-state: no flag -> not frozen",
                    _read_freeze_state("dave", flag, keepf) is False)
        # flag present, keep-file absent -> DEFAULT_KEEP fallback; dave frozen, hibiki not.
        open(flag, "w").close()
        ok &= check("freeze-state: flag + default keep -> dave frozen",
                    _read_freeze_state("dave", flag, keepf) is True)
        ok &= check("freeze-state: flag + default keep -> hibiki not frozen",
                    _read_freeze_state("hibiki", flag, keepf) is False)
        # explicit keep-file listing dave -> dave not frozen.
        with open(keepf, "w") as fh:
            fh.write("dave\nclaudia\n")
        ok &= check("freeze-state: keep-file lists dave -> not frozen",
                    _read_freeze_state("dave", flag, keepf) is False)

    # 20. (Chad #964 fail-safe) flag present but keep-file UNREADABLE (not merely
    #     absent) -> OSError -> NOT frozen (drive), since FALSE idle is dangerous.
    #     Simulated with a directory at the keep-path: exists()=True, open() raises
    #     IsADirectoryError (an OSError subclass).
    with tempfile.TemporaryDirectory() as d:
        flag = os.path.join(d, "planning-freeze.enabled")
        open(flag, "w").close()
        keep_dir = os.path.join(d, "keep-as-dir")
        os.mkdir(keep_dir)  # unreadable-as-file -> OSError on open
        ok &= check("freeze-state: keep-file OSError -> not frozen (fail-safe busy)",
                    _read_freeze_state("dave", flag, keep_dir) is False)

    # --- Card 9fb626a2: structured boss_waiting=1 flag honouring (NoA threshold=7d) ---
    # A card with the structured DB flag boss_waiting=1 is waiting on the Boss, not on
    # the worker. Unlike the text awaiting-marker (which auto-expires at 48h), this flag
    # is an explicit, non-rotting signal: the OWNER never drives it, and only the
    # ORCHESTRATOR surfaces it, and only after it has been unmoved > 7 days. The sec3
    # text-marker expiry (Thor PR#882 FLAG-2) is untouched -- this is an orthogonal
    # structured override, not a revert.
    BW_H = 7 * 24.0

    # 21. (THE FIX, ff15559d) own boss_waiting=1 card with an EXPIRED awaiting-text
    #     (67 days) -> PARKED, NOT mine. Pre-fix this fell into MINE -> false TICK_DRIVE.
    r = classify([card("bw1", assignee="dave", desc="awaiting-dominik", age_h=67 * 24,
                       boss_waiting=1)], "dave", NOW)
    ok &= check("boss_waiting owner + expired marker -> parked, not mine",
                r["idle_ok"] is True and r["counts"]["mine"] == 0 and r["counts"]["parked"] == 1)

    # 22. own boss_waiting=1 card, fresh, no marker -> PARKED (not mine).
    r = classify([card("bw2", assignee="dave", age_h=2, boss_waiting=1)], "dave", NOW)
    ok &= check("boss_waiting owner fresh -> parked",
                r["idle_ok"] is True and r["counts"]["parked"] == 1)

    # 23. A worker never nudges its own boss_waiting card even when very stale (>7d):
    #     it waits on the Boss, not on the worker -> still PARKED, never nudgeable.
    r = classify([card("bw3", assignee="dave", age_h=30 * 24, boss_waiting=1)], "dave", NOW)
    ok &= check("boss_waiting worker-owned >7d -> parked (worker never nudges)",
                r["idle_ok"] is True and r["counts"]["nudgeable"] == 0)

    # 24. Orchestrator surfaces a stale (>7d) boss_waiting card to the SURFACE bucket
    #     so it reaches the morning-brief aging-flag -- the escalation path. Card
    #     f8a97803 part 3: this is a surface-to-Boss item, NOT an owner-poke, so it
    #     lands in `surface` (not nudgeable) and does NOT force idle_ok False.
    r = classify([card("bw4", assignee="dave", age_h=8 * 24, boss_waiting=1)], "marveen", NOW)
    ok &= check("orch: boss_waiting >7d -> surface (not nudgeable), idle",
                r["counts"]["surface"] == 1 and r["counts"]["nudgeable"] == 0
                and r["idle_ok"] is True)

    # 25. Orchestrator does NOT surface a boss_waiting card younger than 7 days ->
    #     parked, idle (no sub-weekly Boss nag).
    r = classify([card("bw5", assignee="dave", age_h=3 * 24, boss_waiting=1)], "marveen", NOW)
    ok &= check("orch: boss_waiting <7d -> parked+idle (no nag)",
                r["idle_ok"] is True and r["counts"]["parked"] == 1)

    # 26. A non-orchestrator worker still ignores a PEER's boss_waiting card entirely.
    r = classify([card("bw6", assignee="hibiki", age_h=30 * 24, boss_waiting=1)], "dave", NOW)
    ok &= check("non-orch ignores peer boss_waiting card -> idle",
                r["idle_ok"] is True and r["counts"]["parked"] == 0)

    # 27. boss_waiting=0 is unaffected: an expired marker still falls into MINE
    #     (guards against over-parking -- the flag must be the ONLY trigger).
    r = classify([card("bw7", assignee="dave", desc="awaiting-dominik", age_h=67 * 24,
                       boss_waiting=0)], "dave", NOW)
    ok &= check("boss_waiting=0 + expired marker -> busy (unchanged)",
                r["idle_ok"] is False and r["counts"]["mine"] == 1)

    # 28. Truthy variants of the flag (int 1, bool True, str "1") all park for the owner;
    #     falsey variants (0, "0", "", None) do not.
    for val in (1, True, "1"):
        r = classify([card("bwT", assignee="dave", age_h=2, boss_waiting=val)], "dave", NOW)
        ok &= check(f"boss_waiting truthy {val!r} -> parked", r["counts"]["parked"] == 1)
    for val in (0, "0", "", None):
        r = classify([card("bwF", assignee="dave", age_h=2, boss_waiting=val)], "dave", NOW)
        ok &= check(f"boss_waiting falsey {val!r} -> mine", r["counts"]["mine"] == 1)

    # 29. Orchestrator owns its OWN stale boss_waiting card -> SURFACE, not nudgeable
    #     (card f8a97803 part 3 -- surface-to-Boss, not an owner-poke -> idle).
    r = classify([card("bw8", assignee="marveen", age_h=10 * 24, boss_waiting=1)], "marveen", NOW)
    ok &= check("orch owns stale boss_waiting -> surface, not nudgeable, idle",
                r["counts"]["surface"] == 1 and r["counts"]["nudgeable"] == 0
                and r["idle_ok"] is True)

    # --- Card 9b7f7221 (option A): status=waiting is NOT MINE-drivable --------------
    # An owner's `waiting` card with no boss_waiting / parked_until / fresh marker has
    # no autonomous next step (done is ask-first) -> it must NOT churn in MINE. It is
    # PARKED ("waiting-unclosable"), while in_progress/planned still drive.

    # 30. Own waiting card, boss_waiting=0, no marker -> PARKED, idle (THE churn fix).
    r = classify([card("w1", assignee="dave", status="waiting", age_h=72)], "dave", NOW)
    ok &= check("own waiting card (bw=0) -> parked, not mine, idle",
                r["idle_ok"] is True and r["counts"]["mine"] == 0
                and r["counts"]["parked"] == 1)

    # 31. Own in_progress card still drives -> MINE, busy (waiting-only exclusion).
    r = classify([card("w2", assignee="dave", status="in_progress", age_h=72)], "dave", NOW)
    ok &= check("own in_progress -> mine, busy",
                r["idle_ok"] is False and r["counts"]["mine"] == 1)

    # 32. Own planned card still drives -> MINE, busy.
    r = classify([card("w3", assignee="dave", status="planned", age_h=72)], "dave", NOW)
    ok &= check("own planned -> mine, busy",
                r["idle_ok"] is False and r["counts"]["mine"] == 1)

    # 33. A waiting card WITH boss_waiting=1 still parks via the boss_waiting path
    #     (unchanged) -- the waiting-exclusion is not the only gate.
    r = classify([card("w4", assignee="dave", status="waiting", age_h=2,
                       boss_waiting=1)], "dave", NOW)
    ok &= check("own waiting + boss_waiting=1 -> parked, idle",
                r["idle_ok"] is True and r["counts"]["parked"] == 1)

    # 34. A waiting card with a FRESH awaiting-marker still parks via the marker path.
    r = classify([card("w5", assignee="dave", status="waiting",
                       desc="awaiting-dominik", age_h=10)], "dave", NOW)
    ok &= check("own waiting + fresh marker -> parked, idle",
                r["idle_ok"] is True and r["counts"]["parked"] == 1)

    # --- Card f8a97803: nudge-cooldown ledger + idle when all nudgeable are cooled --
    # A nudge is a MESSAGE, not a card move, so a freshly-nudged stale card re-enters
    # NUDGEABLE every 15 min. The cooldown ledger (keyed on LAST NUDGE) parks it for
    # 24h, so idle_ok becomes TRUE once every nudgeable is cooled. Fail-safe: a
    # missing entry = never-nudged = stays nudgeable (BUSY side).

    # 35. All nudgeable within 24h cooldown -> idle (the token-waste loop killed).
    led = {"nd1": NOW - 1 * H, "nd2": NOW - 2 * H}  # both nudged recently
    cards_cool = [card("nd1", assignee="hibiki", age_h=48),
                  card("nd2", assignee="gauge", age_h=100)]
    r = classify(cards_cool, "marveen", NOW, nudge_ledger=led)
    ok &= check("all nudgeable within cooldown -> idle (parked by cooldown)",
                r["idle_ok"] is True and r["counts"]["nudgeable"] == 0
                and r["counts"]["parked"] == 2)

    # 36. One high/urgent delegated-stale card, NEVER nudged (empty ledger) -> still
    #     nudgeable -> NOT idle. The adversarial gate: never swallow a real drive.
    r = classify([card("nd3", assignee="hibiki", age_h=48, priority="high")],
                 "marveen", NOW, nudge_ledger={})
    ok &= check("high delegated-stale never nudged -> nudgeable, not idle",
                r["idle_ok"] is False and r["counts"]["nudgeable"] == 1)

    # 37. mine>0 -> NOT idle regardless of cooldown state (own fresh card dominates).
    r = classify([card("nd4", assignee="marveen", age_h=1),
                  card("nd5", assignee="hibiki", age_h=48)],
                 "marveen", NOW, nudge_ledger={"nd5": NOW - 1 * H})
    ok &= check("mine>0 -> not idle even when nudgeables cooled",
                r["idle_ok"] is False and r["counts"]["mine"] == 1)

    # 38. Cooldown is keyed on LAST NUDGE, not card age: a card nudged 25h ago
    #     RE-SURFACES to nudgeable (a genuinely-ignored card cannot hide forever).
    r = classify([card("nd6", assignee="hibiki", age_h=100)],
                 "marveen", NOW, nudge_ledger={"nd6": NOW - 25 * H})
    ok &= check("nudge 25h ago (expired cooldown) -> re-surfaces nudgeable, not idle",
                r["idle_ok"] is False and r["counts"]["nudgeable"] == 1)

    # 39. Corrupt/empty ledger -> fail-safe BUSY: a stale card we cannot prove we
    #     nudged stays nudgeable (never cool a card without proof).
    r = classify([card("nd7", assignee="hibiki", age_h=100)],
                 "marveen", NOW, nudge_ledger=None)
    ok &= check("None ledger (fail-safe) -> nudgeable, not idle",
                r["idle_ok"] is False and r["counts"]["nudgeable"] == 1)

    # 40. Unassigned-stale honours the cooldown too (same orchestrator-adopt path).
    r = classify([card("nd8", assignee="", age_h=100)],
                 "marveen", NOW, nudge_ledger={"nd8": NOW - 1 * H})
    ok &= check("unassigned-stale cooled -> parked, idle",
                r["idle_ok"] is True and r["counts"]["parked"] == 1)

    # 41. Ledger load/record round-trip + _nudge_cooled predicate (fail-safe paths).
    from classify import load_nudge_ledger, record_nudge, _nudge_cooled
    with tempfile.TemporaryDirectory() as d:
        lpath = os.path.join(d, "ledger.json")
        ok &= check("load missing ledger -> {}", load_nudge_ledger(lpath) == {})
        record_nudge("cardX", NOW, lpath)
        led2 = load_nudge_ledger(lpath)
        ok &= check("record+load round-trips", led2.get("cardX") == NOW)
        ok &= check("_nudge_cooled fresh -> True", _nudge_cooled("cardX", NOW + H, led2) is True)
        ok &= check("_nudge_cooled >24h -> False",
                    _nudge_cooled("cardX", NOW + 25 * H, led2) is False)
        ok &= check("_nudge_cooled unknown card -> False",
                    _nudge_cooled("other", NOW, led2) is False)
        # corrupt file -> {} (fail-safe, never-nudged)
        with open(lpath, "w") as fh:
            fh.write("{not json")
        ok &= check("corrupt ledger -> {} (fail-safe)", load_nudge_ledger(lpath) == {})

    # --- identity-migration canonicalization (card d8271cf5) -----------------
    # The live bug: cards owned by the canonical id 'noa' never matched the
    # autopilot agent 'marveen' (raw string compare) -> mine=0 forever -> a false
    # TICK_DRIVE every heartbeat and the orchestrator could never drive its own
    # lane. Canonicalizing both sides must make them one agent, both directions.
    r = classify([card("cd1", assignee="noa", age_h=1)], "marveen", NOW)
    ok &= check("noa-owned card is MINE for marveen", r["counts"]["mine"] == 1 and not r["idle_ok"])
    r = classify([card("cd2", assignee="marveen", age_h=1)], "noa", NOW)
    ok &= check("marveen-owned card is MINE for noa", r["counts"]["mine"] == 1 and not r["idle_ok"])
    # NEGATIVE / over-claim guard: a genuine peer (dave) is NOT swept up by the
    # alias. For agent 'noa' a dave-owned stale card is a peer nudgeable, NOT mine.
    r = classify([card("cd3", assignee="dave", age_h=100)], "noa", NOW)
    ok &= check("dave card NOT mine for noa (no over-claim)",
                r["counts"]["mine"] == 0 and r["counts"]["nudgeable"] == 1)
    # _canon maps legacy->canonical, passes peers/canonical through verbatim.
    ok &= check("_canon marveen -> noa", _canon("marveen") == "noa")
    ok &= check("_canon MARVEEN (case/ws) -> noa", _canon("  MARVEEN ") == "noa")
    ok &= check("_canon noa -> noa (idempotent)", _canon("noa") == "noa")
    ok &= check("_canon dave -> dave (peer verbatim)", _canon("dave") == "dave")

    print("\n" + ("ALL PASS" if ok else "SOME FAILED"))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.path.insert(0, ".")
    raise SystemExit(main())
