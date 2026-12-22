"""Run: python3 -I -m unittest discover -s nyflow-link/tests (from the repo root). Needs psycopg; skipped without it."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "app"))
try:
    import staff
except ImportError:
    staff = None


@unittest.skipUnless(staff, "psycopg not installed")
class StaffTest(unittest.TestCase):
    def test_off_unless_turned_on(self):
        for flag, on in ((None, False), ("", False), ("false", False), ("true", True), ("TRUE", True)):
            a = staff.StaffAuth({"LINK_STAFF_LOGIN": flag}, "")
            self.assertEqual((a.enabled, a.problems()), (on, []))
            self.assertEqual(a.required("POST", "/api/triage/record", "er"), on)

    def test_bad_settings_stop_the_start(self):
        for env in ({"LINK_STAFF_LOGIN": "ture"}, {"LINK_STAFF_IDLE_MIN": "0"}, {"LINK_STAFF_IDLE_MIN": "61"}, {"LINK_STAFF_IDLE_MIN": "ten"}):
            self.assertEqual(len(staff.StaffAuth(env, "").problems()), 1, env)

    def test_which_requests_need_a_person(self):
        a = staff.StaffAuth({"LINK_STAFF_LOGIN": "true"}, "")
        self.assertTrue(a.required("POST", "/api/cards/toggle", "er"))
        self.assertTrue(a.required("POST", "/api/triage/record", None))
        self.assertFalse(a.required("POST", "/api/cards/toggle", "reg"))
        self.assertFalse(a.required("GET", "/api/triage/recent", "er"))
        self.assertFalse(a.required("POST", "/api/tap", None))

    def test_pin_rules(self):
        for bad in ("12345", "1234567890123", "12345a", "123456", "890123", "654321", "777777", "482913 "):
            self.assertIsNotNone(staff.pin_problem(bad, "1001"), bad)
        self.assertIsNotNone(staff.pin_problem("482913", "482913"))
        self.assertIsNone(staff.pin_problem("482913", "1001"))
        self.assertTrue(all(staff.pin_problem(staff.temp_pin("1001"), "1001") is None for _ in range(200)))

    def test_hash(self):
        h = staff.hash_pin("482913")
        self.assertNotIn("482913", h)
        self.assertNotEqual(h, staff.hash_pin("482913"))
        self.assertTrue(staff.pin_matches("482913", h))
        self.assertFalse(staff.pin_matches("482914", h))


if __name__ == "__main__":
    unittest.main()
