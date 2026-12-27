#!/usr/bin/env python3
"""Documentation and structure check for MuxPay.

Checks:
  1. Required files exist and are non-empty.
  2. Relative Markdown links resolve to existing files, and a `#fragment` names a heading of the file it points to.
  3. Issue ids mentioned in docs exist in the planning manifest (catches stale references).
  4. No secret-looking material (Stellar secret seeds, private key blocks, common token prefixes).

Exit code 1 on any failure. No network access.
"""
from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts" / "planning"))
import github_planning as gp  # noqa: E402

REQUIRED = """
README.md LICENSE CONTRIBUTING.md SECURITY.md CHANGELOG.md .gitignore .env.example
.github/PULL_REQUEST_TEMPLATE.md .github/workflows/ci.yml .github/dependabot.yml
.github/ISSUE_TEMPLATE/bug_report.yml .github/ISSUE_TEMPLATE/feature_request.yml
docs/README.md
docs/research/ecosystem-analysis.md docs/research/technical-validation.md
docs/product/vision.md docs/product/problem-statement.md docs/product/product-requirements.md
docs/product/user-personas.md docs/product/user-journeys.md docs/product/use-cases.md
docs/product/mvp-scope.md docs/product/roadmap.md docs/product/competitive-positioning.md
docs/architecture/overview.md docs/architecture/system-design.md docs/architecture/backend-architecture.md
docs/architecture/smart-contract-architecture.md docs/architecture/indexer-architecture.md
docs/architecture/database-design.md docs/architecture/sdk-architecture.md
docs/architecture/security-architecture.md docs/architecture/integration-architecture.md
docs/architecture/deployment-architecture.md docs/architecture/decisions/README.md
docs/security/threat-model.md docs/security/key-management.md docs/security/api-security.md
docs/security/webhook-security.md
docs/operations/deployment.md docs/operations/monitoring.md docs/operations/backup-and-recovery.md
docs/operations/incident-response.md
docs/demo/demo-plan.md docs/api/README.md
docs/development/conventions.md docs/development/planning-workflow.md
docs/planning/execution-plan.md docs/planning/github-setup.md docs/planning/open-questions.md
docs/planning/issue-index.md
planning/labels.toml planning/milestones.toml
""".split()

ADR_MIN = 15
LINK_RE = re.compile(r"\]\(([^)\s]+)\)")
# Issue id prefixes owned by the manifest. Other id families (VF, A, H, E, TR, T, FR, NFR, Q, UC) are not issues.
ISSUE_RE = re.compile(r"(?<![A-Za-z0-9-])((?:DM|QA|RL|[RFCSBIPWKD])-\d{2})(?![0-9])")
SECRET_PATTERNS = [
    (re.compile(r"\bS[A-Z2-7]{55}\b"), "Stellar secret seed"),
    (re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----"), "private key block"),
    (re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b"), "GitHub token"),
    (re.compile(r"\bAKIA[0-9A-Z]{16}\b"), "AWS access key id"),
    (re.compile(r"\bsk-[A-Za-z0-9]{20,}\b"), "API secret key"),
]

SKIP_DIRS = {".git", "node_modules", "target", "dist"}

FENCE_RE = re.compile(r"^ {0,3}(```|~~~)")
HEADING_RE = re.compile(r"^ {0,3}#{1,6}\s+(.*?)\s*#*\s*$")
INLINE_MARKUP_RE = re.compile(r"[`*]|<[^>]*>")
MD_LINK_TEXT_RE = re.compile(r"\[([^\]]*)\]\([^)]*\)")


def slugify(heading: str) -> str:
    """The anchor GitHub gives a heading: link text kept, markup dropped, lower case, punctuation removed, spaces to hyphens."""
    text = MD_LINK_TEXT_RE.sub(r"\1", heading)
    text = INLINE_MARKUP_RE.sub("", text).strip().lower()
    text = re.sub(r"[^\w\- ]", "", text, flags=re.UNICODE)
    return text.replace(" ", "-")


def anchors_of(markdown: str) -> set[str]:
    """Every anchor of a Markdown file: its headings (outside code fences), with GitHub's `-1`, `-2` suffix for repeats."""
    seen: dict[str, int] = {}
    anchors: set[str] = set()
    fence = None
    for line in markdown.splitlines():
        marker = FENCE_RE.match(line)
        if marker:
            fence = None if fence == marker.group(1) else (fence or marker.group(1))
            continue
        if fence:
            continue
        heading = HEADING_RE.match(line)
        if not heading:
            continue
        slug = slugify(heading.group(1))
        count = seen.get(slug, 0)
        seen[slug] = count + 1
        anchors.add(slug if count == 0 else f"{slug}-{count}")
    return anchors


def text_files():
    for p in ROOT.rglob("*"):
        if p.is_file() and not (set(p.relative_to(ROOT).parts) & SKIP_DIRS):
            if p.suffix in {".md", ".toml", ".yml", ".yaml", ".json", ".py", ".sh", ".example"} or p.name in {".env.example", ".gitignore"}:
                yield p


def main() -> int:
    errors: list[str] = []

    for rel in REQUIRED:
        p = ROOT / rel
        if not p.is_file() or p.stat().st_size == 0:
            errors.append(f"missing or empty: {rel}")

    adrs = sorted((ROOT / "docs/architecture/decisions").glob("0*.md"))
    if len(adrs) < ADR_MIN:
        errors.append(f"expected at least {ADR_MIN} ADRs, found {len(adrs)}")
    for a in adrs:
        body = a.read_text()
        for section in ("## Context", "## Decision", "## Alternatives considered", "## Consequences"):
            if section not in body:
                errors.append(f"{a.relative_to(ROOT)}: missing section '{section}'")
        if "Status:" not in body:
            errors.append(f"{a.relative_to(ROOT)}: missing Status")

    # manifest ids
    labels, milestones, issues = gp.load()
    by_id, merrors, _ = gp.validate(labels, milestones, issues)
    errors += [f"manifest: {e}" for e in merrors]
    known = set(by_id)

    for p in text_files():
        rel = p.relative_to(ROOT)
        try:
            body = p.read_text()
        except UnicodeDecodeError:
            continue
        for rx, name in SECRET_PATTERNS:
            if rx.search(body):
                errors.append(f"{rel}: looks like a {name}")
        if p.suffix == ".md":
            for m in LINK_RE.finditer(body):
                target = m.group(1)
                if target.startswith(("http://", "https://", "mailto:")):
                    continue
                path, _, fragment = target.partition("#")
                destination = p if not path else (p.parent / path).resolve()
                if path and not destination.exists():
                    errors.append(f"{rel}: broken link -> {target}")
                    continue
                if fragment and destination.suffix == ".md" and destination.is_file():
                    if fragment.lower() not in anchors_of(destination.read_text()):
                        errors.append(f"{rel}: no heading for the anchor -> {target}")
            # issue ids only matter in docs, not in the manifest/index itself (already validated)
            if rel.parts[0] in {"docs", "README.md"} or str(rel) in {"README.md", "CONTRIBUTING.md"}:
                for m in ISSUE_RE.finditer(body):
                    if m.group(1) not in known:
                        errors.append(f"{rel}: unknown issue id {m.group(1)}")

    for e in sorted(set(errors)):
        print("ERROR", e)
    print(f"checked {len(REQUIRED)} required files, {len(adrs)} ADRs, {len(known)} issues: "
          f"{len(set(errors))} problem(s)")
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
