#!/usr/bin/env python3
"""Mutation check of the vault's authorization and destination rules (C-04).

For each rule below it changes `contracts/vault/src/lib.rs` the way a careless edit would, runs `cargo test`, and expects
the tests to FAIL. A mutant that survives means a rule the tests do not protect. The file is restored after every mutant,
even on Ctrl-C.

Usage: scripts/vault-mutation-check.py [--list] [--properties-only]

`--properties-only` runs only the property tests of C-08 (src/properties.rs) against each mutant, to show that the invariants over
random sequences catch them on their own, without the unit tests.
Exit code: 0 when every mutant was caught by a failing test, 1 when one survived, 2 when a mutant does not compile (it proves
nothing, fix the script) or the unmodified tests do not pass.
"""
from __future__ import annotations

import os
import pathlib
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent / "contracts" / "vault"
LIB = ROOT / "src" / "lib.rs"
PROPERTIES_ONLY = "--properties-only" in sys.argv

# (name, text that must occur exactly once, replacement)
RULES = [
    ("sweep: sends to the owner instead of the treasury", "let treasury = Self::treasury(env.clone())?;", "let treasury = Self::owner(env.clone())?;"),
    ("sweep: sends to the operator instead of the treasury", "let treasury = Self::treasury(env.clone())?;", "let treasury = Self::operator(env.clone())?;"),
    ("amount: zero is accepted", "if amount <= 0 {", "if amount < 0 {"),
    ("amount: negative is accepted", "if amount <= 0 {", "if amount == 0 {"),
    ("withdraw: skips the amount check", "Self::check_amount(amount)?;\n        Self::renew(&env);\n        Self::send(&env, &token, &to, amount);", "Self::renew(&env);\n        Self::send(&env, &token, &to, amount);"),
    ("sweep: skips the amount check", "Self::check_amount(amount)?;\n        let treasury", "let treasury"),
    ("init: can run twice", "return Err(Error::AlreadyInitialized);", "()"),
    # Cross effects that a test of one function at a time can miss, and that the invariants over sequences cannot (C-08).
    (
        "set_operator: also replaces the treasury",
        "env.storage().instance().set(&DataKey::Operator, &new);",
        "env.storage().instance().set(&DataKey::Operator, &new);\n        env.storage().instance().set(&DataKey::Treasury, &new);",
    ),
    (
        "set_treasury: also replaces the operator",
        "env.storage().instance().set(&DataKey::Treasury, &new);",
        "env.storage().instance().set(&DataKey::Treasury, &new);\n        env.storage().instance().set(&DataKey::Operator, &new);",
    ),
    (
        "withdraw: the operator signs instead of the owner",
        "Self::owner(env.clone())?.require_auth();\n        Self::check_amount(amount)?;",
        "Self::operator(env.clone())?.require_auth();\n        Self::check_amount(amount)?;",
    ),
    (
        "sweep: the owner signs instead of the operator",
        "Self::operator(env.clone())?.require_auth();\n        Self::check_amount(amount)?;",
        "Self::owner(env.clone())?.require_auth();\n        Self::check_amount(amount)?;",
    ),
    ("sweep: sends one unit less than asked", "Self::send(&env, &token, &treasury, amount);", "Self::send(&env, &token, &treasury, amount - 1);"),
    ("withdraw: sends one unit more than asked", "Self::send(&env, &token, &to, amount);", "Self::send(&env, &token, &to, amount + 1);"),
]


def occurrences(text: str, needle: str) -> list[int]:
    out, start = [], 0
    while (i := text.find(needle, start)) != -1:
        out.append(i)
        start = i + len(needle)
    return out


def build_mutants(original: str) -> list[tuple[str, str]]:
    mutants: list[tuple[str, str]] = []
    # Every require_auth() call, one at a time, wherever it is: removing any of them must be noticed.
    needle = ".require_auth();"
    for n, pos in enumerate(occurrences(original, needle), start=1):
        line_start = original.rfind("\n", 0, pos) + 1
        line = original[line_start : original.find("\n", pos)]
        fn = original.rfind("pub fn ", 0, pos)
        name = original[fn + 7 : original.find("(", fn)]
        mutants.append((f"{name}: `{line.strip()}` removed (#{n})", original[:pos] + ";" + original[pos + len(needle) :]))
    for name, old, new in RULES:
        found = occurrences(original, old)
        if len(found) != 1:
            sys.exit(f"cannot apply '{name}': {old!r} occurs {len(found)} times in lib.rs (expected 1); update this script")
        mutants.append((name, original.replace(old, new)))
    return mutants


def run_tests() -> str:
    """'pass', 'fail' (a test failed) or 'broken' (the mutant does not compile, which proves nothing)."""
    command = ["cargo", "test", "--quiet"] + (["properties"] if PROPERTIES_ONLY else [])
    env = {**os.environ, "VAULT_PROPERTY_SEQUENCES": "150"} if PROPERTIES_ONLY else None
    result = subprocess.run(command, cwd=ROOT, capture_output=True, text=True, env=env)
    if result.returncode == 0:
        return "pass"
    return "broken" if "could not compile" in result.stderr else "fail"


def main() -> int:
    original = LIB.read_text()
    mutants = build_mutants(original)
    if "--list" in sys.argv:
        for name, _ in mutants:
            print(name)
        return 0
    print(f"{len(mutants)} mutants; checking that the unmodified tests pass first")
    if run_tests() != "pass":
        print("the tests do not pass without any mutation: fix them first", file=sys.stderr)
        return 2
    survived, broken = [], []
    try:
        for name, text in mutants:
            LIB.write_text(text)
            outcome = run_tests()
            label = {"fail": "caught  ", "pass": "SURVIVED", "broken": "BROKEN  "}[outcome]
            print(f"{label}  {name}", flush=True)
            if outcome == "pass":
                survived.append(name)
            elif outcome == "broken":
                broken.append(name)
    finally:
        LIB.write_text(original)
    caught = len(mutants) - len(survived) - len(broken)
    print(f"\n{caught} caught, {len(survived)} survived, {len(broken)} did not compile")
    if broken:
        return 2
    return 1 if survived else 0


if __name__ == "__main__":
    sys.exit(main())
