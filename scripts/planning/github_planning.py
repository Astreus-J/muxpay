#!/usr/bin/env python3
"""MuxPay planning tool.

Reads planning/labels.toml, planning/milestones.toml and planning/issues/*.toml.

Commands:
  validate                 Check the manifests (ids, dependencies, cycles, priorities). No network.
  stats                    Print counts, estimates, parallel levels and the critical path. No network.
  render --out DIR         Write one Markdown body per issue into DIR. No network.
  index                    Regenerate docs/planning/issue-index.md. No network.
  apply --repo O/R         Create labels, milestones and issues on GitHub.
                           Requires --yes (or --dry-run, which only prints what would happen).

Nothing here stores or prints credentials; GitHub access goes through the authenticated `gh` CLI.
NOTE: validate, stats, render, index and `apply --dry-run` are tested. The real `apply` path has NOT
been exercised against GitHub yet; review the dry-run output and check the read-back summary it prints.
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import tempfile
import time
import tomllib
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PLAN = ROOT / "planning"

PRIORITIES = {
    "P0": ("priority: critical", "Essential for the MVP"),
    "P1": ("priority: high", "Important for the MVP"),
    "P2": ("priority: medium", "Post-MVP"),
    "P3": ("priority: low", "Future enhancement"),
}
TYPES = {"feature", "bug", "documentation", "research", "infrastructure", "security"}
REQUIRED = [
    "id", "title", "milestone", "priority", "type", "est", "deps",
    "description", "context", "objective", "scope", "acceptance", "technical",
]
ID_RE = re.compile(r"^[A-Z]{1,2}-\d{2}$")

DOD = [
    "Implementation merged to `main` through a pull request that links this issue",
    "Tests that fail without the change are included and pass in CI",
    "Lint, typecheck and CI are green",
    "Documentation updated (and the ADR, if a decision changed)",
    "Every acceptance criterion above is checked, with evidence linked in the closing comment",
    "No secrets, keys or personal data in code, logs, fixtures or screenshots",
]


def load():
    labels = tomllib.loads((PLAN / "labels.toml").read_text())["label"]
    milestones = tomllib.loads((PLAN / "milestones.toml").read_text())["milestone"]
    issues = []
    for f in sorted((PLAN / "issues").glob("*.toml")):
        for item in tomllib.loads(f.read_text()).get("issue", []):
            item["_file"] = f.name
            issues.append(item)
    return labels, milestones, issues


def validate(labels, milestones, issues):
    errors, warnings = [], []
    label_names = {l["name"] for l in labels}
    ms = {m["number"]: m for m in milestones}
    by_id = {}
    for i in issues:
        iid = i.get("id", "<missing id>")
        for key in REQUIRED:
            if key not in i:
                errors.append(f"{iid}: missing field '{key}'")
        if iid in by_id:
            errors.append(f"{iid}: duplicate id")
        by_id[iid] = i
        if not ID_RE.match(iid):
            errors.append(f"{iid}: id does not match {ID_RE.pattern}")
        if i.get("priority") not in PRIORITIES:
            errors.append(f"{iid}: bad priority {i.get('priority')}")
        if i.get("type") not in TYPES:
            errors.append(f"{iid}: bad type {i.get('type')}")
        if i.get("milestone") not in ms:
            errors.append(f"{iid}: unknown milestone {i.get('milestone')}")
        if f"type: {i.get('type')}" not in label_names:
            errors.append(f"{iid}: no label for type {i.get('type')}")
        for a in i.get("areas", []):
            if f"area: {a}" not in label_names:
                errors.append(f"{iid}: unknown area '{a}'")
        if not i.get("acceptance"):
            errors.append(f"{iid}: empty acceptance criteria")
        if not i.get("scope"):
            errors.append(f"{iid}: empty scope")
    for iid, i in by_id.items():
        for d in i.get("deps", []):
            if d not in by_id:
                errors.append(f"{iid}: dependency {d} does not exist")
                continue
            if d == iid:
                errors.append(f"{iid}: depends on itself")
            dep = by_id[d]
            if i["priority"] == "P0" and dep["priority"] != "P0":
                errors.append(f"{iid} (P0) depends on {d} ({dep['priority']}): a P0 cannot wait on a lower priority")
            if ms.get(dep["milestone"]) and ms.get(i["milestone"]) and \
                    ms[dep["milestone"]]["due_on"] > ms[i["milestone"]]["due_on"]:
                warnings.append(f"{iid} (M{i['milestone']}, due {ms[i['milestone']]['due_on'][:10]}) depends on {d} "
                                f"scheduled later (M{dep['milestone']}, due {ms[dep['milestone']]['due_on'][:10]})")
    # cycle detection
    state = {}

    def visit(n, path):
        if state.get(n) == 1:
            errors.append("dependency cycle: " + " -> ".join(path + [n]))
            return
        if state.get(n) == 2:
            return
        state[n] = 1
        for d in by_id[n].get("deps", []):
            if d in by_id:
                visit(d, path + [n])
        state[n] = 2

    for n in by_id:
        visit(n, [])
    return by_id, errors, warnings


def levels(by_id):
    memo = {}

    def lvl(n):
        if n not in memo:
            deps = [d for d in by_id[n]["deps"] if d in by_id]
            memo[n] = 0 if not deps else 1 + max(lvl(d) for d in deps)
        return memo[n]

    return {n: lvl(n) for n in by_id}


def critical_path(by_id, only=None):
    """Longest path by estimate, optionally restricted to a set of ids."""
    ids = sorted(only) if only is not None else sorted(by_id)
    memo = {}

    def best(n):
        if n in memo:
            return memo[n]
        deps = sorted(d for d in by_id[n]["deps"] if d in ids)
        if not deps:
            memo[n] = (by_id[n]["est"], [n])
        else:
            c, p = max((best(d) for d in deps), key=lambda x: x[0])
            memo[n] = (c + by_id[n]["est"], p + [n])
        return memo[n]

    return max((best(n) for n in ids), key=lambda x: x[0])


def blocks(by_id):
    out = defaultdict(list)
    for iid, i in by_id.items():
        for d in i["deps"]:
            out[d].append(iid)
    return out


def issue_labels(i):
    labels = [f"type: {i['type']}"]
    labels += [f"area: {a}" for a in i.get("areas", [])]
    labels.append(PRIORITIES[i["priority"]][0])
    if i["priority"] in ("P0", "P1"):
        labels.append("hackathon-mvp")
    return labels


def checklist(items):
    return "\n".join(f"- [ ] {x}" for x in items)


def render_body(i, by_id, ms, number_of=None):
    """number_of: id -> '#123'; when None, dependencies are rendered by id."""
    def ref(d):
        label = f"{d} {by_id[d]['title']}"
        return f"{number_of[d]} ({label})" if number_of and d in number_of else f"`{d}` {by_id[d]['title']}"

    deps = i["deps"]
    blocked = blocks(by_id).get(i["id"], [])
    dep_lines = "\n".join(f"- Blocked by {ref(d)}" for d in deps) or "- None (can start immediately)"
    blk_lines = "\n".join(f"- Blocks {ref(b)}" for b in blocked) or "- None"
    reqs = ", ".join(i.get("reqs", [])) or "n/a"
    m = ms[i["milestone"]]
    return f"""> **{i['id']}** · Priority **{i['priority']}** ({PRIORITIES[i['priority']][1]}) · Estimate **{i['est']} ideal days** · Requirements: {reqs}

## Description
{i['description']}

## Context
{i['context']}

## Objective
{i['objective']}

## Scope
{checklist(i['scope'])}

## Acceptance criteria
{checklist(i['acceptance'])}

## Technical considerations
{i['technical']}

## Dependencies
{dep_lines}

Downstream:
{blk_lines}

## Priority
{i['priority']}: {PRIORITIES[i['priority']][1]}

## Milestone
{m['title']}

## Labels
{' · '.join('`' + l + '`' for l in issue_labels(i))}

## Definition of Done
{checklist(DOD)}
"""


def cmd_validate(args):
    labels, milestones, issues = load()
    by_id, errors, warnings = validate(labels, milestones, issues)
    for w in warnings:
        print("WARN ", w)
    for e in errors:
        print("ERROR", e)
    print(f"{len(issues)} issues, {len(milestones)} milestones, {len(labels)} labels, "
          f"{len(errors)} errors, {len(warnings)} warnings")
    return 1 if errors else 0


def stats_data(by_id, milestones):
    ms_title = {m["number"]: m["title"] for m in milestones}
    by_pri = defaultdict(lambda: [0, 0.0])
    by_ms = defaultdict(lambda: [0, 0.0])
    for i in by_id.values():
        by_pri[i["priority"]][0] += 1
        by_pri[i["priority"]][1] += i["est"]
        by_ms[i["milestone"]][0] += 1
        by_ms[i["milestone"]][1] += i["est"]
    p0 = [n for n, i in by_id.items() if i["priority"] == "P0"]
    p01 = [n for n, i in by_id.items() if i["priority"] in ("P0", "P1")]
    return ms_title, by_pri, by_ms, critical_path(by_id, p0), critical_path(by_id, p01)


def cmd_stats(args):
    labels, milestones, issues = load()
    by_id, errors, _ = validate(labels, milestones, issues)
    if errors:
        print("manifest invalid; run validate")
        return 1
    ms_title, by_pri, by_ms, cp0, cp01 = stats_data(by_id, milestones)
    print("By priority (count, ideal days):")
    for p in sorted(by_pri):
        print(f"  {p}: {by_pri[p][0]:3d} issues  {by_pri[p][1]:5.2f} d")
    print("By milestone:")
    for m in sorted(by_ms):
        print(f"  {ms_title[m]}: {by_ms[m][0]} issues  {by_ms[m][1]:.2f} d")
    print(f"P0 critical path: {cp0[0]:.2f} d  {' -> '.join(cp0[1])}")
    print(f"P0+P1 critical path: {cp01[0]:.2f} d  {' -> '.join(cp01[1])}")
    lv = levels(by_id)
    roots = sorted(n for n, i in by_id.items() if not i["deps"])
    print("Issues with no dependencies:", ", ".join(roots))
    return 0


def cmd_render(args):
    labels, milestones, issues = load()
    by_id, errors, _ = validate(labels, milestones, issues)
    if errors:
        print("manifest invalid; run validate")
        return 1
    ms = {m["number"]: m for m in milestones}
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    for iid, i in by_id.items():
        (out / f"{iid}.md").write_text(f"# [{iid}] {i['title']}\n\n" + render_body(i, by_id, ms))
    print(f"rendered {len(by_id)} issue bodies into {out}")
    return 0


def cmd_index(args):
    labels, milestones, issues = load()
    by_id, errors, warnings = validate(labels, milestones, issues)
    if errors:
        print("manifest invalid; run validate")
        return 1
    ms_title, by_pri, by_ms, cp0, cp01 = stats_data(by_id, milestones)
    lv = levels(by_id)
    lines = [
        "# Issue Index",
        "",
        "Generated by `scripts/planning/github_planning.py index` from `planning/issues/*.toml`. Do not edit by hand.",
        "Estimates are **ideal days for one builder**, planning guesses and not commitments.",
        "",
        "## Totals",
        "",
        "| Priority | Issues | Ideal days |",
        "|---|---|---|",
    ]
    for p in sorted(by_pri):
        lines.append(f"| {p} | {by_pri[p][0]} | {by_pri[p][1]:.2f} |")
    lines += ["", "| Milestone | Issues | Ideal days |", "|---|---|---|"]
    for m in sorted(by_ms):
        lines.append(f"| {ms_title[m]} | {by_ms[m][0]} | {by_ms[m][1]:.2f} |")
    lines += [
        "",
        f"**Critical path, P0 only:** {cp0[0]:.2f} ideal days: " + " → ".join(cp0[1]),
        "",
        f"**Critical path, P0 + P1:** {cp01[0]:.2f} ideal days: " + " → ".join(cp01[1]),
        "",
        "Dependency level 0 means the issue has no dependencies and can start immediately; issues on the same level can run in parallel.",
        "",
    ]
    for m in sorted(ms_title):
        lines += [f"## {ms_title[m]}", "", "| ID | Title | Pri | Days | Level | Depends on | Labels |", "|---|---|---|---|---|---|---|"]
        for iid, i in by_id.items():
            if i["milestone"] != m:
                continue
            deps = ", ".join(i["deps"]) or "none"
            labels_s = ", ".join(l.split(": ")[-1] for l in issue_labels(i) if l.startswith("area:"))
            lines.append(f"| {iid} | {i['title']} | {i['priority']} | {i['est']} | {lv[iid]} | {deps} | {labels_s} |")
        lines.append("")
    if warnings:
        lines += ["## Scheduling warnings", ""] + [f"- {w}" for w in warnings] + [""]
    path = ROOT / "docs" / "planning" / "issue-index.md"
    path.write_text("\n".join(lines))
    print(f"wrote {path.relative_to(ROOT)}")
    return 0


def gh(args_list, repo=None, dry=False, input_text=None):
    cmd = ["gh"] + args_list
    if dry:
        print("DRY  ", " ".join(cmd))
        return ""
    res = subprocess.run(cmd, capture_output=True, text=True, input=input_text)
    if res.returncode != 0:
        raise RuntimeError(f"gh {' '.join(args_list[:3])} failed: {res.stderr.strip()}")
    return res.stdout


def cmd_apply(args):
    if not args.dry_run and not args.yes:
        print("refusing to change GitHub without --yes (or use --dry-run)")
        return 2
    labels, milestones, issues = load()
    by_id, errors, _ = validate(labels, milestones, issues)
    if errors:
        print("manifest invalid; run validate")
        return 1
    repo = args.repo
    dry = args.dry_run
    ms = {m["number"]: m for m in milestones}

    if not dry:
        info = json.loads(gh(["repo", "view", repo, "--json", "nameWithOwner,visibility,url"]))
        print(f"target repository: {info['nameWithOwner']} ({info['visibility']}) {info['url']}")

    # 1. labels (--force updates an existing label with the same name)
    for l in labels:
        gh(["label", "create", l["name"], "--color", l["color"], "--description", l["description"],
            "--force", "--repo", repo], dry=dry)

    # 2. milestones
    existing_ms = {}
    if not dry:
        for m in json.loads(gh(["api", f"repos/{repo}/milestones?state=all&per_page=100"])):
            existing_ms[m["title"]] = m["number"]
    for m in milestones:
        if m["title"] in existing_ms:
            continue
        gh(["api", "-X", "POST", f"repos/{repo}/milestones", "-f", f"title={m['title']}",
            "-f", f"description={m['description']}", "-f", f"due_on={m['due_on']}"], dry=dry)

    # 3. issues (idempotent by '[ID]' title prefix)
    existing = {}
    if not dry:
        page = 1
        while True:
            batch = json.loads(gh(["api", f"repos/{repo}/issues?state=all&per_page=100&page={page}"]))
            if not batch:
                break
            for it in batch:
                if "pull_request" in it:
                    continue
                m = re.match(r"^\[([A-Z]{1,2}-\d{2})\]", it["title"])
                if m:
                    existing[m.group(1)] = it["number"]
            page += 1
    numbers = dict(existing)
    for iid, i in by_id.items():
        if iid in numbers:
            continue
        body = render_body(i, by_id, ms)
        with tempfile.NamedTemporaryFile("w", suffix=".md", delete=False) as fh:
            fh.write(body)
            body_file = fh.name
        cmd = ["issue", "create", "--repo", repo, "--title", f"[{iid}] {i['title']}",
               "--body-file", body_file, "--milestone", ms[i["milestone"]]["title"]]
        for lab in issue_labels(i):
            cmd += ["--label", lab]
        out = gh(cmd, dry=dry)
        if not dry:
            numbers[iid] = int(out.strip().rsplit("/", 1)[-1])
            print(f"created {iid} -> #{numbers[iid]}")
            time.sleep(1.0)  # stay clear of GitHub secondary rate limits

    # 4. second pass: replace dependency ids by real issue numbers
    if not dry:
        refs = {k: f"#{v}" for k, v in numbers.items()}
        for iid, i in by_id.items():
            body = render_body(i, by_id, ms, number_of=refs)
            gh(["issue", "edit", str(numbers[iid]), "--repo", repo, "--body-file", "-"], input_text=body)
            time.sleep(0.5)

        # 5. verify by reading back
        got = {}
        page = 1
        while True:
            batch = json.loads(gh(["api", f"repos/{repo}/issues?state=all&per_page=100&page={page}"]))
            if not batch:
                break
            for it in batch:
                m = re.match(r"^\[([A-Z]{1,2}-\d{2})\]", it["title"])
                if m and "pull_request" not in it:
                    got[m.group(1)] = it
            page += 1
        missing = sorted(set(by_id) - set(got))
        print(f"verified on GitHub: {len(got)} of {len(by_id)} issues present; missing: {missing or 'none'}")
        lab_n = len(json.loads(gh(["api", f"repos/{repo}/labels?per_page=100"])))
        ms_n = len(json.loads(gh(["api", f"repos/{repo}/milestones?state=all&per_page=100"])))
        print(f"verified on GitHub: {lab_n} labels (includes GitHub defaults), {ms_n} milestones")
        return 1 if missing else 0
    return 0


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("validate").set_defaults(fn=cmd_validate)
    sub.add_parser("stats").set_defaults(fn=cmd_stats)
    r = sub.add_parser("render")
    r.add_argument("--out", required=True)
    r.set_defaults(fn=cmd_render)
    sub.add_parser("index").set_defaults(fn=cmd_index)
    a = sub.add_parser("apply")
    a.add_argument("--repo", required=True, help="OWNER/NAME")
    a.add_argument("--yes", action="store_true", help="confirm changes on GitHub")
    a.add_argument("--dry-run", action="store_true", help="print the gh commands only")
    a.set_defaults(fn=cmd_apply)
    args = p.parse_args()
    sys.exit(args.fn(args))


if __name__ == "__main__":
    main()
