"""Unit tests for the GitHub Project board automation. No network access."""

from __future__ import annotations

import argparse
import contextlib
import io
import sys
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts" / "planning"))
import github_planning as gp  # noqa: E402


class BoardSpecTests(unittest.TestCase):
    def setUp(self):
        self.labels, self.milestones, self.issues = gp.load()
        self.by_id, self.errors, _ = gp.validate(self.labels, self.milestones, self.issues)
        self.ms = {m["number"]: m for m in self.milestones}
        self.specs = gp.board_field_specs(self.milestones)

    def test_manifest_is_valid(self):
        self.assertEqual(self.errors, [])
        self.assertEqual(len(self.by_id), 101)

    def test_fields_match_the_issue_contract(self):
        specs = {spec["name"]: spec for spec in self.specs}
        self.assertEqual(list(specs), ["Status", "Priority", "Milestone", "Estimate"])
        self.assertEqual(dict(specs["Status"]["options"]), dict(gp.BOARD_STATUSES))
        self.assertEqual(specs["Milestone"]["data_type"], "MILESTONE")
        self.assertTrue(specs["Milestone"]["builtin"])
        self.assertEqual(specs["Estimate"]["data_type"], "NUMBER")
        self.assertEqual([name for name, _ in specs["Priority"]["options"]], ["P0", "P1", "P2", "P3"])

    def test_closed_issue_is_done_and_open_issue_keeps_its_status(self):
        issue = self.by_id["B-01"]
        wanted = gp.desired_issue_fields(issue, self.ms)
        current = {**wanted, "Status": "In progress"}
        closed = {"state": "CLOSED"}
        statuses = {name for name, _ in gp.BOARD_STATUSES}
        self.assertEqual(gp.issue_field_edits(issue, self.ms, closed, current, statuses), [
            ("Status", "value", "Done"),
        ])
        current["Status"] = "In progress"
        self.assertEqual(gp.issue_field_edits(issue, self.ms, {"state": "OPEN"}, current, statuses), [])

    def test_missing_fields_are_filled_and_milestone_is_not_edited(self):
        issue = self.by_id["W-01"]
        edits = gp.issue_field_edits(issue, self.ms, {"state": "OPEN"}, {}, {"Backlog", "Ready"})
        self.assertIn(("Priority", "value", issue["priority"]), edits)
        self.assertIn(("Estimate", "number", float(issue["est"])), edits)
        self.assertIn(("Status", "value", "Backlog"), edits)
        self.assertFalse(any(field == "Milestone" for field, _, _ in edits))

    def test_option_update_keeps_existing_ids(self):
        existing = [{"id": "p0", "name": "P0", "color": "GRAY"}]
        with mock.patch.object(gp, "graphql") as graphql:
            gp.update_single_select_field("field", existing, [("P0", "RED"), ("P1", "ORANGE")])
        payload = graphql.call_args.args[1]["input"]["singleSelectOptions"]
        self.assertEqual(payload[0], {"name": "P0", "color": "RED", "description": "", "id": "p0"})
        self.assertEqual(payload[1], {"name": "P1", "color": "ORANGE", "description": ""})

    def test_field_values_include_milestone_and_estimate(self):
        item = {
            "fieldValues": {"nodes": [
                {"__typename": "ProjectV2ItemFieldMilestoneValue", "milestone": {"title": "M2 Project Foundation"},
                 "field": {"name": "Milestone"}},
                {"__typename": "ProjectV2ItemFieldSingleSelectValue", "name": "P1", "field": {"name": "Priority"}},
                {"__typename": "ProjectV2ItemFieldNumberValue", "number": 0.25, "field": {"name": "Estimate"}},
            ]}
        }
        self.assertEqual(gp.project_field_values(item), {
            "Milestone": "M2 Project Foundation", "Priority": "P1", "Estimate": 0.25,
        })

    def test_verification_reports_a_missing_item(self):
        project = {
            "fields": {"nodes": [
                {"name": "Status", "dataType": "SINGLE_SELECT", "options": [
                    {"name": name, "color": color} for name, color in gp.BOARD_STATUSES
                ]},
                {"name": "Priority", "dataType": "SINGLE_SELECT", "options": [
                    {"name": name, "color": gp.PRIORITY_COLORS[name]} for name in gp.PRIORITY_COLORS
                ]},
                {"name": "Milestone", "dataType": "MILESTONE", "options": []},
                {"name": "Estimate", "dataType": "NUMBER", "options": []},
            ]},
            "views": {"nodes": [{"name": view["name"], "layout": view["layout"]} for view in gp.BOARD_VIEWS]},
        }
        items = []
        issue_info = {}
        for iid, issue in self.by_id.items():
            if iid == "W-08":
                continue
            wanted = gp.desired_issue_fields(issue, self.ms)
            issue_info[iid] = {"state": "OPEN"}
            nodes = [
                {"__typename": "ProjectV2ItemFieldMilestoneValue", "milestone": {"title": wanted["Milestone"]},
                 "field": {"name": "Milestone"}},
                {"__typename": "ProjectV2ItemFieldSingleSelectValue", "name": wanted["Priority"],
                 "field": {"name": "Priority"}},
                {"__typename": "ProjectV2ItemFieldNumberValue", "number": wanted["Estimate"],
                 "field": {"name": "Estimate"}},
                {"__typename": "ProjectV2ItemFieldSingleSelectValue", "name": "Backlog", "field": {"name": "Status"}},
            ]
            items.append({
                "id": iid,
                "content": {"__typename": "Issue", "title": f"[{iid}] {issue['title']}", "state": "OPEN"},
                "fieldValues": {"nodes": nodes},
            })
        errors = gp.verify_board(project, items, self.by_id, issue_info, self.ms, self.specs)
        self.assertTrue(any("W-08" in error for error in errors))
        self.assertTrue(any("board issue count" in error for error in errors))


class BoardCommandTests(unittest.TestCase):
    def args(self, **overrides):
        values = {
            "repo": "Astreus-J/muxpay", "owner": None, "title": "MuxPay",
            "project_number": None, "yes": False, "dry_run": False,
        }
        values.update(overrides)
        return argparse.Namespace(**values)

    def test_dry_run_prints_the_plan_without_calling_gh(self):
        output = io.StringIO()
        with mock.patch.object(gp, "gh", side_effect=AssertionError("network")), contextlib.redirect_stdout(output):
            self.assertEqual(gp.cmd_board(self.args(dry_run=True)), 0)
        text = output.getvalue()
        self.assertIn("field Milestone: MILESTONE (built-in)", text)
        self.assertIn("101 issues", text)
        self.assertIn("Board (BOARD_LAYOUT)", text)

    def test_refuses_to_change_github_without_yes(self):
        self.assertEqual(gp.cmd_board(self.args()), 2)

    def test_scope_error_is_detected(self):
        self.assertTrue(gp.scope_error("missing required scopes [read:project]"))
        self.assertTrue(gp.scope_error("INSUFFICIENT_SCOPES"))
        self.assertFalse(gp.scope_error("502 Bad Gateway"))

    def test_retry_recovers_from_a_transient_502(self):
        calls = []

        def fake_gh(args):
            calls.append(args)
            if len(calls) == 1:
                raise RuntimeError("502 Bad Gateway")
            return "ok"

        with mock.patch.object(gp, "gh", side_effect=fake_gh), mock.patch.object(gp.time, "sleep"):
            self.assertEqual(gp.gh_retry(["project", "item-add"]), "ok")
        self.assertEqual(len(calls), 2)


if __name__ == "__main__":
    unittest.main()
