#!/usr/bin/env python3
"""Assign GitHub issues from planning/assignments.toml.

Each issue gets its owner from the map plus the project owner as co-assignee.
Idempotent: only adds missing assignees, never removes anyone.

Usage:
  python3 -I scripts/planning/assign_issues.py --repo ORG/REPO --dry-run
  python3 -I scripts/planning/assign_issues.py --repo ORG/REPO --yes
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
ID_RE = re.compile(r"^\[([A-Z]+-\d+)\]")


def gh(args: list[str]) -> str:
    r = subprocess.run(["gh", *args], capture_output=True, text=True)
    if r.returncode != 0:
        sys.exit(f"gh {' '.join(args[:3])} failed: {r.stderr.strip()}")
    return r.stdout


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--repo", required=True)
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--dry-run", action="store_true")
    g.add_argument("--yes", action="store_true")
    args = ap.parse_args()

    cfg = tomllib.loads((ROOT / "planning/assignments.toml").read_text())
    owner = cfg["owner"]
    wanted: dict[str, set[str]] = {}
    for person, v in cfg["people"].items():
        for iid in v["issues"]:
            if iid in wanted:
                sys.exit(f"{iid} is assigned twice")
            wanted[iid] = {person, owner}

    assignable = set(gh(["api", f"repos/{args.repo}/assignees", "--paginate", "--jq", ".[].login"]).split())
    missing_users = {p for s in wanted.values() for p in s} - assignable
    if missing_users:
        sys.exit(f"not assignable on {args.repo}: {sorted(missing_users)}")

    issues = json.loads(gh(["issue", "list", "--repo", args.repo, "--state", "all", "--limit", "500",
                            "--json", "number,title,assignees"]))
    found = {}
    for i in issues:
        m = ID_RE.match(i["title"])
        if m:
            found[m.group(1)] = i
    if set(found) != set(wanted):
        sys.exit(f"mismatch. in map only: {sorted(set(wanted)-set(found))}; on GitHub only: {sorted(set(found)-set(wanted))}")

    changed = 0
    for iid in sorted(found, key=lambda k: found[k]["number"]):
        have = {a["login"] for a in found[iid]["assignees"]}
        add = sorted(wanted[iid] - have)
        if not add:
            continue
        changed += 1
        cmd = ["issue", "edit", str(found[iid]["number"]), "--repo", args.repo, "--add-assignee", ",".join(add)]
        if args.dry_run:
            print("DRY", iid, "#%d" % found[iid]["number"], "+", ",".join(add))
        else:
            gh(cmd)
            print("assigned", iid, "#%d" % found[iid]["number"], "->", ",".join(add))

    if args.yes:
        after = json.loads(gh(["issue", "list", "--repo", args.repo, "--state", "all", "--limit", "500",
                               "--json", "number,title,assignees"]))
        bad = []
        for i in after:
            m = ID_RE.match(i["title"])
            if m and not wanted[m.group(1)] <= {a["login"] for a in i["assignees"]}:
                bad.append(m.group(1))
        print(f"verified on GitHub: {len(wanted) - len(bad)} of {len(wanted)} issues have the expected assignees; wrong or missing: {bad or 'none'}")
        return 1 if bad else 0
    print(f"{changed} issue(s) would change")
    return 0


if __name__ == "__main__":
    sys.exit(main())
