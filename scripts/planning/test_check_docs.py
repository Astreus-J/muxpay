"""Tests of the anchor rules of scripts/check_docs.py (no network)."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import check_docs  # noqa: E402


class SlugTests(unittest.TestCase):
    def test_follows_githubs_rules(self):
        cases = {
            "Steps (F-06, C-05, DM-01)": "steps-f-06-c-05-dm-01",
            "Rehearsal record (RL-03)": "rehearsal-record-rl-03",
            "Part 1: your own API, a customer, a webhook": "part-1-your-own-api-a-customer-a-webhook",
            "`W…` destination generation": "w-destination-generation",
            "The [vault](vault.md) role": "the-vault-role",
            "What the SDK has, and does not": "what-the-sdk-has-and-does-not",
            "Snake_case stays": "snake_case-stays",
        }
        for heading, slug in cases.items():
            self.assertEqual(check_docs.slugify(heading), slug, heading)


class AnchorTests(unittest.TestCase):
    def test_lists_headings_and_numbers_repeats(self):
        text = "# Title\n\n## Same\n\ntext\n\n## Same\n\n### Same ###\n"
        self.assertEqual(check_docs.anchors_of(text), {"title", "same", "same-1", "same-2"})

    def test_ignores_headings_inside_code_fences(self):
        text = "# Real\n\n```bash\n# not a heading\n```\n\n~~~\n## nor this\n~~~\n\n## After\n"
        self.assertEqual(check_docs.anchors_of(text), {"real", "after"})

    def test_a_longer_fence_is_not_closed_by_the_other_kind(self):
        text = "```\n~~~\n# inside\n```\n# Out\n"
        self.assertEqual(check_docs.anchors_of(text), {"out"})


if __name__ == "__main__":
    unittest.main()
