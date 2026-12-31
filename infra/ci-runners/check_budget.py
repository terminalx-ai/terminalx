#!/usr/bin/env python3
"""Enforce a wall-clock duration budget for a CI job and print a concise summary.

Intended as a CI ratchet: fails when a warm-cache job regresses past its budget
so slowdowns are caught in the commit that introduces them instead of drifting.
"""

import argparse
import os
import sys
import time


def format_duration(seconds: int) -> str:
    minutes, rem = divmod(max(0, seconds), 60)
    return f"{minutes}m{rem:02d}s" if minutes else f"{rem}s"


def evaluate(elapsed: int, budget: int, warm: bool, job: str) -> tuple[bool, str]:
    status = "warm" if warm else "cold"
    summary = f"{job} took {format_duration(elapsed)} ({elapsed}s, cache: {status}); budget: {format_duration(budget)} ({budget}s)."
    if warm and elapsed > budget:
        return False, f"::error::{job} exceeded its {format_duration(budget)} warm-cache budget ({format_duration(elapsed)})"
    return True, summary


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--job", required=True, help="Human-readable job label")
    parser.add_argument("--started", type=int, required=True, help="Unix epoch seconds when the job started")
    parser.add_argument("--budget", type=int, required=True, help="Warm-cache wall-clock budget in seconds")
    parser.add_argument("--warm", choices=("true", "false"), required=True, help="Whether caches were warm")
    parser.add_argument("--now", type=int, default=None, help="Override current Unix epoch seconds (for tests)")
    args = parser.parse_args(argv)

    now = int(time.time()) if args.now is None else args.now
    elapsed = max(0, now - args.started)
    warm = args.warm == "true"
    ok, line = evaluate(elapsed, args.budget, warm, args.job)
    print(line)
    if summary_path := os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(summary_path, "a", encoding="utf-8") as stream:
            stream.write(f"**Budget check:** {line}\n")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
