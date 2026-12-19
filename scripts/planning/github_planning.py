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
  board --repo O/R         Create or update the GitHub Project board from the manifests.
                           Requires --yes (or --dry-run, which only prints the plan).

Nothing here stores or prints credentials; GitHub access goes through the authenticated `gh` CLI.
The `board` command needs a token with the `project` scope (`gh auth refresh -s project`).
NOTE: validate, stats, render, index and `apply --dry-run` are tested. The real `apply` path has NOT
been exercised against GitHub yet; review the dry-run output and check the read-back summary it prints.
The `board` path is idempotent and verifies the project items, fields and views by reading them back.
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

BOARD_TITLE = "MuxPay"
BOARD_STATUSES = [
    ("Backlog", "GRAY"),
    ("Ready", "BLUE"),
    ("In progress", "YELLOW"),
    ("In review", "PURPLE"),
    ("Done", "GREEN"),
]
PRIORITY_COLORS = {"P0": "RED", "P1": "ORANGE", "P2": "YELLOW", "P3": "GREEN"}
BOARD_VIEWS = [
    {"name": "Board", "layout": "BOARD_LAYOUT"},
    {"name": "By priority", "layout": "TABLE_LAYOUT"},
    {"name": "By milestone", "layout": "TABLE_LAYOUT"},
]

PROJECT_QUERY = """
query($login: String!, $number: Int!) {
  owner: @ROOT@(login: $login) {
    projectV2(number: $number) { ...ProjectBoard }
  }
}
fragment ProjectBoard on ProjectV2 {
  id
  title
  url
  number
  fields(first: 50) {
    nodes {
      __typename
      ... on ProjectV2FieldCommon { id name dataType }
      ... on ProjectV2SingleSelectField { options { id name color } }
    }
  }
  views(first: 20) { nodes { id name layout } }
}
"""

ITEMS_QUERY = """
query($login: String!, $number: Int!, $after: String) {
  owner: @ROOT@(login: $login) {
    projectV2(number: $number) { items(first: 100, after: $after) { ...ProjectItems } }
  }
}
fragment ProjectItems on ProjectV2ItemConnection {
  nodes { ...ProjectItem }
  pageInfo { hasNextPage endCursor }
}
fragment ProjectItem on ProjectV2Item {
  id
  content {
    __typename
    ... on Issue { number url title state }
  }
  fieldValues(first: 20) {
    nodes {
      __typename
      ... on ProjectV2ItemFieldMilestoneValue { milestone { title } field { ... on ProjectV2FieldCommon { name } } }
      ... on ProjectV2ItemFieldSingleSelectValue { name field { ... on ProjectV2FieldCommon { name } } }
      ... on ProjectV2ItemFieldNumberValue { number field { ... on ProjectV2FieldCommon { name } } }
    }
  }
}
"""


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


def gh_retry(args_list, attempts=4):
    transient = ("502 Bad Gateway", "503 Service Unavailable", "504 Gateway Timeout", "secondary rate limit")
    for attempt in range(1, attempts + 1):
        try:
            return gh(args_list)
        except RuntimeError as exc:
            if attempt == attempts or not any(marker in str(exc) for marker in transient):
                raise
            print(f"transient GitHub error, retrying ({attempt}/{attempts - 1})")
            time.sleep(2 * attempt)


def graphql(query, variables=None):
    payload = json.dumps({"query": query, "variables": variables or {}})
    data = json.loads(gh(["api", "graphql", "--input", "-"], input_text=payload))
    if data.get("errors"):
        messages = "; ".join(e.get("message", str(e)) for e in data["errors"])
        raise RuntimeError(f"GitHub GraphQL error: {messages}")
    return data["data"]


def project_from_data(data):
    owner = data.get("owner") or data.get("org") or data.get("usr")
    if owner and owner.get("projectV2"):
        return owner["projectV2"]
    return None


def owner_kind(owner):
    try:
        gh(["api", f"orgs/{owner}", "--silent"])
        return "org"
    except RuntimeError:
        return "user"


def fetch_project(owner, number, kind):
    root = "organization" if kind == "org" else "user"
    query = PROJECT_QUERY.replace("@ROOT@", root)
    project = project_from_data(graphql(query, {"login": owner, "number": int(number)}))
    if not project:
        raise RuntimeError(f"project #{number} not found for owner {owner}")
    return project


def resolve_project(owner, title, kind, number=None):
    """Return (project, created). Reuse an existing project by number or exact title."""
    if number:
        return fetch_project(owner, number, kind), False
    listed = json.loads(gh(["project", "list", "--owner", owner, "--format", "json", "-L", "100"]))
    projects = listed.get("projects", []) if isinstance(listed, dict) else listed
    for item in projects:
        if item.get("title") == title:
            return fetch_project(owner, int(item["number"]), kind), False
    created = json.loads(gh(["project", "create", "--owner", owner, "--title", title, "--format", "json"]))
    number = created.get("number") if isinstance(created, dict) else None
    if not number:
        listed = json.loads(gh(["project", "list", "--owner", owner, "--format", "json", "-L", "100"]))
        projects = listed.get("projects", []) if isinstance(listed, dict) else listed
        match = next((p for p in projects if p.get("title") == title), None)
        if not match:
            raise RuntimeError(f"gh project create returned no number and '{title}' was not listed")
        number = match["number"]
    return fetch_project(owner, int(number), kind), True


def board_field_specs(milestones):
    specs = [
        {"name": "Status", "data_type": "SINGLE_SELECT", "options": list(BOARD_STATUSES), "builtin": True},
        {"name": "Priority", "data_type": "SINGLE_SELECT",
         "options": [(p, PRIORITY_COLORS[p]) for p in sorted(PRIORITIES)], "builtin": False},
        {"name": "Milestone", "data_type": "MILESTONE", "options": [], "builtin": True},
        {"name": "Estimate", "data_type": "NUMBER", "options": [], "builtin": False},
    ]
    return specs


def options_need_update(existing, spec_options):
    existing_by_name = {o["name"]: o for o in existing}
    if set(existing_by_name) != {name for name, _ in spec_options}:
        return True
    return any(existing_by_name[name].get("color") != color for name, color in spec_options)


def update_single_select_field(field_id, existing_options, spec_options):
    existing_by_name = {o["name"]: o for o in existing_options}
    options = []
    for name, color in spec_options:
        option = {"name": name, "color": color, "description": ""}
        if name in existing_by_name and existing_by_name[name].get("id"):
            option["id"] = existing_by_name[name]["id"]
        options.append(option)
    graphql(
        """mutation($input: UpdateProjectV2FieldInput!) {
             updateProjectV2Field(input: $input) { projectV2Field { __typename } }
           }""",
        {"input": {"fieldId": field_id, "singleSelectOptions": options}},
    )


def ensure_board_fields(owner, number, project, specs, kind):
    changed = False
    fields = {f["name"]: f for f in (project.get("fields") or {}).get("nodes", [])}
    for spec in specs:
        if spec["name"] in fields:
            continue
        if spec["builtin"]:
            raise RuntimeError(f"built-in field '{spec['name']}' is missing from project #{number}")
        cmd = ["project", "field-create", str(number), "--owner", owner, "--name", spec["name"],
               "--data-type", spec["data_type"], "--format", "json"]
        if spec["options"]:
            cmd += ["--single-select-options", ",".join(name for name, _ in spec["options"])]
        gh_retry(cmd)
        print(f"created field {spec['name']} ({spec['data_type']})")
        changed = True
    if changed:
        project = fetch_project(owner, number, kind)
        fields = {f["name"]: f for f in (project.get("fields") or {}).get("nodes", [])}

    options_changed = False
    for spec in specs:
        current = fields.get(spec["name"])
        if not current:
            raise RuntimeError(f"field '{spec['name']}' is still missing after creation")
        if current.get("dataType") != spec["data_type"]:
            raise RuntimeError(f"field '{spec['name']}' has type {current.get('dataType')}, expected {spec['data_type']}")
        if spec["data_type"] == "SINGLE_SELECT" and options_need_update(current.get("options", []), spec["options"]):
            update_single_select_field(current["id"], current.get("options", []), spec["options"])
            print(f"updated options for field {spec['name']}")
            options_changed = True
    if options_changed:
        project = fetch_project(owner, number, kind)
    for spec in specs:
        current = {f["name"]: f for f in (project.get("fields") or {}).get("nodes", [])}.get(spec["name"])
        if not current:
            raise RuntimeError(f"field '{spec['name']}' is still missing")
        if current.get("dataType") != spec["data_type"]:
            raise RuntimeError(f"field '{spec['name']}' has the wrong type after update")
        if spec["data_type"] == "SINGLE_SELECT" and options_need_update(current.get("options", []), spec["options"]):
            raise RuntimeError(f"field '{spec['name']}' options did not stick")
    return project


def ensure_board_views(project):
    views = (project.get("views") or {}).get("nodes", [])
    by_name = {v["name"]: v for v in views}
    desired_names = {v["name"] for v in BOARD_VIEWS}
    leftovers = [v for v in views if v["name"] not in desired_names and v["name"].lower().startswith("view ")]
    for spec in BOARD_VIEWS:
        current = by_name.get(spec["name"])
        if current:
            if current.get("layout") != spec["layout"]:
                graphql(
                    """mutation($input: UpdateProjectV2ViewInput!) {
                         updateProjectV2View(input: $input) { projectV2View { id name layout } }
                       }""",
                    {"input": {"viewId": current["id"], "layout": spec["layout"]}},
                )
                print(f"updated view {spec['name']} ({spec['layout']})")
            continue
        if spec["name"] == "Board" and leftovers:
            view = leftovers.pop(0)
            graphql(
                """mutation($input: UpdateProjectV2ViewInput!) {
                     updateProjectV2View(input: $input) { projectV2View { id name layout } }
                   }""",
                {"input": {"viewId": view["id"], "name": "Board", "layout": spec["layout"]}},
            )
            print(f"renamed default view to {spec['name']} ({spec['layout']})")
            continue
        graphql(
            """mutation($input: CreateProjectV2ViewInput!) {
                 createProjectV2View(input: $input) { projectV2View { id name layout } }
               }""",
            {"input": {"projectId": project["id"], "name": spec["name"], "layout": spec["layout"]}},
        )
        print(f"created view {spec['name']} ({spec['layout']})")


def fetch_repo_issues(repo):
    found = {}
    page = 1
    while True:
        batch = json.loads(gh(["api", f"repos/{repo}/issues?state=all&per_page=100&page={page}"]))
        if not batch:
            break
        for item in batch:
            if "pull_request" in item:
                continue
            match = re.match(r"^\[([A-Z]{1,2}-\d{2})\]", item.get("title", ""))
            if match:
                found[match.group(1)] = {
                    "number": item["number"],
                    "url": item["html_url"],
                    "state": item["state"],
                    "milestone": (item.get("milestone") or {}).get("title"),
                }
        page += 1
    return found


def fetch_project_items(owner, number, kind):
    items = []
    after = None
    query = ITEMS_QUERY.replace("@ROOT@", "organization" if kind == "org" else "user")
    while True:
        data = graphql(query, {"login": owner, "number": int(number), "after": after})
        project = project_from_data(data)
        if not project:
            raise RuntimeError(f"project #{number} not found for owner {owner}")
        connection = project["items"]
        items.extend(connection["nodes"])
        if not connection["pageInfo"]["hasNextPage"]:
            return items
        after = connection["pageInfo"]["endCursor"]


def item_issue_id(item):
    content = item.get("content") or {}
    if content.get("__typename") != "Issue":
        return None
    match = re.match(r"^\[([A-Z]{1,2}-\d{2})\]", content.get("title") or "")
    return match.group(1) if match else None


def project_field_values(item):
    values = {}
    for node in (item.get("fieldValues") or {}).get("nodes", []):
        field_name = (node.get("field") or {}).get("name")
        if not field_name:
            continue
        if node.get("milestone") and node["milestone"].get("title"):
            values[field_name] = node["milestone"]["title"]
        elif node.get("name") is not None:
            values[field_name] = node["name"]
        elif node.get("number") is not None:
            values[field_name] = node["number"]
    return values


def desired_issue_fields(issue, ms):
    return {
        "Priority": issue["priority"],
        "Milestone": ms[issue["milestone"]]["title"],
        "Estimate": float(issue["est"]),
    }


def issue_field_edits(issue, ms, issue_info, current, status_names):
    wanted = desired_issue_fields(issue, ms)
    edits = []
    # Milestone is the built-in issue field and syncs from the GitHub issue milestone.
    if current.get("Priority") != wanted["Priority"]:
        edits.append(("Priority", "value", wanted["Priority"]))
    estimate = current.get("Estimate")
    try:
        estimate_matches = estimate is not None and abs(float(estimate) - wanted["Estimate"]) < 1e-9
    except (TypeError, ValueError):
        estimate_matches = False
    if not estimate_matches:
        edits.append(("Estimate", "number", wanted["Estimate"]))
    status = current.get("Status")
    if issue_info["state"].upper() == "CLOSED":
        if status != "Done":
            edits.append(("Status", "value", "Done"))
    elif status not in status_names:
        edits.append(("Status", "value", "Backlog"))
    return edits


def verify_board(project, items, by_id, issue_info, ms, specs):
    errors = []
    fields = {f["name"]: f for f in (project.get("fields") or {}).get("nodes", [])}
    for spec in specs:
        current = fields.get(spec["name"])
        if not current:
            errors.append(f"field '{spec['name']}' is missing")
            continue
        if current.get("dataType") != spec["data_type"]:
            errors.append(f"field '{spec['name']}' has type {current.get('dataType')}")
        if spec["data_type"] == "SINGLE_SELECT" and options_need_update(current.get("options", []), spec["options"]):
            errors.append(f"field '{spec['name']}' options do not match")
    views = {v["name"]: v for v in (project.get("views") or {}).get("nodes", [])}
    for spec in BOARD_VIEWS:
        current = views.get(spec["name"])
        if not current:
            errors.append(f"view '{spec['name']}' is missing")
        elif current.get("layout") != spec["layout"]:
            errors.append(f"view '{spec['name']}' has layout {current.get('layout')}")

    issue_items = [item for item in items if (item.get("content") or {}).get("__typename") == "Issue"]
    board = {}
    for item in issue_items:
        iid = item_issue_id(item)
        if not iid or iid not in by_id:
            title = (item.get("content") or {}).get("title") or item.get("id")
            errors.append(f"unexpected issue on board: {title}")
            continue
        board[iid] = item
    missing = sorted(set(by_id) - set(board))
    if missing:
        errors.append(f"missing from board: {', '.join(missing)}")
    if len(issue_items) != len(by_id) or len(board) != len(by_id):
        errors.append(f"board issue count {len(issue_items)} (manifest {len(by_id)})")
    status_names = {name for name, _ in BOARD_STATUSES}
    for iid, item in board.items():
        current = project_field_values(item)
        wanted = desired_issue_fields(by_id[iid], ms)
        for name in ("Priority", "Milestone"):
            if current.get(name) != wanted[name]:
                errors.append(f"{iid}: {name} is {current.get(name)!r}, expected {wanted[name]!r}")
        estimate = current.get("Estimate")
        try:
            if estimate is None or abs(float(estimate) - wanted["Estimate"]) >= 1e-9:
                errors.append(f"{iid}: Estimate is {estimate!r}, expected {wanted['Estimate']}")
        except (TypeError, ValueError):
            errors.append(f"{iid}: Estimate is {estimate!r}, expected {wanted['Estimate']}")
        status = current.get("Status")
        if status not in status_names:
            errors.append(f"{iid}: Status is {status!r}")
        elif issue_info[iid]["state"].upper() == "CLOSED" and status != "Done":
            errors.append(f"{iid}: closed issue has Status {status!r}, expected 'Done'")
    return errors


def scope_error(message):
    low = message.lower()
    return "insufficient_scopes" in low or "read:project" in low or ("project" in low and "scope" in low)


def cmd_board(args):
    if not args.dry_run and not args.yes:
        print("refusing to change GitHub without --yes (or use --dry-run)")
        return 2
    if "/" not in args.repo:
        print("error: --repo must be OWNER/NAME")
        return 1
    labels, milestones, issues = load()
    by_id, errors, _ = validate(labels, milestones, issues)
    if errors:
        print("manifest invalid; run validate")
        return 1
    owner = args.owner or args.repo.split("/", 1)[0]
    ms = {m["number"]: m for m in milestones}
    specs = board_field_specs(milestones)
    status_names = {name for name, _ in BOARD_STATUSES}

    if args.dry_run:
        print(f"DRY   project: {args.title} (owner {owner}, repository {args.repo})")
        for spec in specs:
            options = ", ".join(name for name, _ in spec["options"])
            suffix = f" [{options}]" if options else (" (built-in)" if spec["builtin"] else "")
            print(f"DRY   field {spec['name']}: {spec['data_type']}{suffix}")
        print("DRY   views: " + ", ".join(f"{v['name']} ({v['layout']})" for v in BOARD_VIEWS))
        print(f"DRY   add missing manifest issues and set Priority, Milestone, Estimate and Status "
              f"for {len(by_id)} issues; closed issues get Done")
        print(f"DRY   read back and require {len(by_id)} issues, fields and views")
        return 0

    try:
        kind = owner_kind(owner)
        project, created = resolve_project(owner, args.title, kind, args.project_number)
        number = int(project["number"])
        print(("created" if created else "using") + f" project {project['title']} #{number}: {project['url']}")
        project = ensure_board_fields(owner, number, project, specs, kind)
        ensure_board_views(project)

        issue_info = fetch_repo_issues(args.repo)
        missing_issues = sorted(set(by_id) - set(issue_info))
        if missing_issues:
            print(f"error: manifest issues missing on GitHub: {', '.join(missing_issues)}")
            return 1
        wrong_milestones = sorted(
            iid for iid in by_id if issue_info[iid]["milestone"] != ms[by_id[iid]["milestone"]]["title"]
        )
        if wrong_milestones:
            print(f"error: GitHub milestone missing or wrong for: {', '.join(wrong_milestones)}")
            return 1

        items = fetch_project_items(owner, number, kind)
        on_board = {item_issue_id(item) for item in items if item_issue_id(item)}
        added = 0
        for iid in sorted(by_id):
            if iid in on_board:
                continue
            gh_retry(["project", "item-add", str(number), "--owner", owner, "--url", issue_info[iid]["url"], "--format", "json"])
            added += 1
            if added % 25 == 0:
                print(f"added {added} issues...")
            time.sleep(0.15)
        print(f"added {added} issue(s) to project #{number}")
        if added:
            for attempt in range(6):
                items = fetch_project_items(owner, number, kind)
                board_ids = {item_issue_id(item) for item in items if item_issue_id(item) in by_id}
                if set(by_id) <= board_ids:
                    break
                time.sleep(2)
        board = {item_issue_id(item): item for item in items if item_issue_id(item) in by_id}
        missing_from_board = sorted(set(by_id) - set(board))
        if missing_from_board:
            print(f"error: not on board after add: {', '.join(missing_from_board)}")
            return 1

        fields_by_name = {f["name"]: f for f in (project.get("fields") or {}).get("nodes", [])}
        field_ids = {name: fields_by_name[name]["id"] for name in ("Priority", "Status", "Estimate")}
        option_ids = {
            name: {o["name"]: o["id"] for o in fields_by_name[name].get("options", [])}
            for name in ("Priority", "Status")
        }
        edits = 0
        for iid in sorted(by_id):
            item = board[iid]
            current = project_field_values(item)
            for field_name, kind, value in issue_field_edits(by_id[iid], ms, issue_info[iid], current, status_names):
                cmd = ["project", "item-edit", "--id", item["id"], "--project-id", project["id"],
                       "--field-id", field_ids[field_name]]
                if kind == "number":
                    cmd += ["--number", f"{value:g}"]
                else:
                    option_id = option_ids[field_name].get(str(value))
                    if not option_id:
                        raise RuntimeError(f"no option '{value}' on field '{field_name}'")
                    cmd += ["--single-select-option-id", option_id]
                gh_retry(cmd)
                edits += 1
                time.sleep(0.05)
        print(f"set {edits} field value(s) across {len(by_id)} issues")

        project = fetch_project(owner, number, kind)
        items = fetch_project_items(owner, number, kind)
        problems = verify_board(project, items, by_id, issue_info, ms, specs)
        if problems:
            for problem in problems:
                print("ERROR", problem)
            print(f"verification failed with {len(problems)} problem(s)")
            return 1
        print(f"verified {len(by_id)} issues on board ({len(by_id)} in manifest), fields and views present")
        print(f"board: {project['url']}")
        return 0
    except RuntimeError as exc:
        message = str(exc)
        if scope_error(message):
            print("error: the GitHub token needs the 'project' scope; run: gh auth refresh -s project")
        print(f"error: {message}")
        return 1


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
    b = sub.add_parser("board")
    b.add_argument("--repo", required=True, help="OWNER/NAME")
    b.add_argument("--owner", default=None, help="project owner login (default: repository owner)")
    b.add_argument("--title", default=BOARD_TITLE, help=f"project title (default: {BOARD_TITLE})")
    b.add_argument("--project-number", type=int, default=None, help="existing project number to reuse")
    b.add_argument("--yes", action="store_true", help="confirm changes on GitHub")
    b.add_argument("--dry-run", action="store_true", help="print the plan only")
    b.set_defaults(fn=cmd_board)
    args = p.parse_args()
    sys.exit(args.fn(args))


if __name__ == "__main__":
    main()
