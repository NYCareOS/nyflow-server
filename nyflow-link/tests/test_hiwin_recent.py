"""lookup_recent_er_visits against a fake HiWin connection (synthetic rows, no real HiWin)."""
import sys
import unittest
from datetime import datetime
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "app"))
import hiwin  # noqa: E402


class FakeCursor:
    def __init__(self, rows, seen):
        self.rows, self.seen = rows, seen

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def execute(self, sql, params):
        self.seen.append((sql, params))

    def fetchall(self):
        return self.rows


class FakeConn:
    def __init__(self, rows, seen):
        self.rows, self.seen, self.closed = rows, seen, False

    def cursor(self):
        return FakeCursor(self.rows, self.seen)

    def close(self):
        self.closed = True


class RecentErVisits(unittest.TestCase):
    def run_with(self, rows, minutes=120):
        seen = []
        conn = FakeConn(rows, seen)
        with mock.patch.object(hiwin, "_connect", return_value=conn):
            out = hiwin.lookup_recent_er_visits(minutes)
        self.assertTrue(conn.closed)
        return out, seen

    def test_groups_by_hn_and_skips_bad_rows(self):
        t = datetime(2026, 12, 22, 7, 30)
        out, seen = self.run_with([
            {"vn": "V1", "hn": 900001, "vstdttm": t, "cln": "20100"},
            {"vn": "V2", "hn": 900001, "vstdttm": t, "cln": "20100"},
            {"vn": "V3", "hn": "900002", "vstdttm": None, "cln": "20100"},
            {"vn": "", "hn": 900003, "vstdttm": t, "cln": "20100"},
            {"vn": "V5", "hn": None, "vstdttm": t, "cln": "20100"},
            {"vn": "V6", "hn": 1234567890123, "vstdttm": t, "cln": "20100"},
        ])
        self.assertEqual(sorted(out), ["900001", "900002"])
        self.assertEqual([v["vn"] for v in out["900001"]], ["V1", "V2"])
        self.assertEqual(out["900001"][0]["visit_type"], "ER")
        self.assertEqual(out["900001"][0]["registered_at"], "2026-12-22T07:30:00+07:00")
        self.assertIsNone(out["900002"][0]["registered_at"])
        sql, params = seen[0]
        self.assertIn("cln = '20100'", sql)
        self.assertNotRegex(sql.lower(), r"\b(fname|lname|pname|cid|brthdate)\b")
        self.assertEqual(params, (120,))

    def test_window_is_clamped(self):
        _, seen = self.run_with([], minutes=99999)
        self.assertEqual(seen[0][1], (720,))
        _, seen = self.run_with([], minutes=1)
        self.assertEqual(seen[0][1], (15,))


if __name__ == "__main__":
    unittest.main()
