"""Run: python3 -I -m unittest discover -s nyflow-link/tests (from the repo root)."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "app"))
import er_beds


class ErBedsTest(unittest.TestCase):
    def test_parse(self):
        for empty in (None, "", "  ", " , ,"):
            self.assertEqual(er_beds.parse(empty), (), repr(empty))
        self.assertEqual(er_beds.parse(" กู้ชีพ 1 ,เตียง   2,, รถเข็น,"), ("กู้ชีพ 1", "เตียง 2", "รถเข็น"))

    def test_good_lists(self):
        for good in ("", "กู้ชีพ 1,กู้ชีพ 2", "ER-01,ER-1234", ",".join(f"เตียง {i}" for i in range(1, 41)), "ก" * 40):
            self.assertEqual(er_beds.problems(er_beds.parse(good)), [], good)

    def test_bad_lists_are_reported_without_repeating_the_text(self):
        for bad in ("เตียง 1,000012345", "เตียง 1,HN 12345", "เตียง 1,๑๒๓๔๕", "เตียง 1,เตียง 1", "เตียง 1,เตียง  1",
                    "เตียง 1," + "ก" * 41, ",".join(f"เตียง {i}" for i in range(1, 42))):
            out = er_beds.problems(er_beds.parse(bad))
            self.assertEqual(len(out), 1, bad)
            self.assertIn("LINK_ER_BEDS", out[0])
            self.assertNotIn("12345", out[0])

    def test_pick_takes_listed_names_only(self):
        beds = er_beds.parse("กู้ชีพ 1,ER-A")
        self.assertEqual(er_beds.pick(beds, " กู้ชีพ 1 "), "กู้ชีพ 1")
        for other in (None, "", "กู้ชีพ", "กู้ชีพ 1 นายสมมติ", "er-a", "000012345", "กู้ชีพ 1,ER-A", ["กู้ชีพ 1"], {"a": 1}, 1, True):
            self.assertIsNone(er_beds.pick(beds, other), repr(other))
        self.assertIsNone(er_beds.pick((), "กู้ชีพ 1"))


if __name__ == "__main__":
    unittest.main()
