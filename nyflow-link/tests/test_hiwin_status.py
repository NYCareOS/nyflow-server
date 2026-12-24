"""HiWin status badge against a fake connection (no real HiWin)."""
import os
import sys
import time
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "app"))
import hiwin  # noqa: E402


class Conn:
    def __init__(self, latest, slave=()):
        self.latest, self.slave, self.sql = latest, slave, []

    def cursor(self):
        return self

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def execute(self, sql):
        self.sql.append(sql)
        if "SLAVE" in sql and isinstance(self.slave, Exception):
            raise self.slave

    def fetchone(self):
        return {"t": self.latest}

    def fetchall(self):
        return self.slave

    def close(self):
        pass


def ago(minutes):
    return datetime.now(hiwin.BKK).replace(tzinfo=None) - timedelta(minutes=minutes)


@mock.patch.dict(os.environ, {"LINK_HIWIN_HOST": "secret-host"})
class Status(unittest.TestCase):
    def state(self, conn, watch=None):
        w = watch or hiwin.Watch()
        w._started = time.monotonic()  # view() must not start its own check here
        with mock.patch.object(hiwin, "_connect", side_effect=conn if isinstance(conn, Exception) else [conn]), mock.patch("builtins.print") as p:
            w.check()
        self.printed = str(p.mock_calls)
        return w.view()

    def test_ok_only_after_a_successful_fresh_read(self):
        w = hiwin.Watch()
        w._started = time.monotonic()
        self.assertEqual(w.view()["state"], "waiting")
        c = Conn(ago(1))
        self.assertEqual(self.state(c, w)["state"], "ok")
        self.assertFalse(any(" hn" in s or " vn" in s for s in c.sql))
        w._ended -= w.TRUST_SEC + 1
        self.assertEqual(w.view()["state"], "waiting")

    def test_late(self):
        old = ago(300)
        self.assertEqual(self.state(Conn(old))["at"], f"{old:%Y-%m-%d %H:%M}")
        for conn in (Conn(old), Conn(None), Conn(ago(1), [{"Seconds_Behind_Master": None}]),
                     Conn(ago(1), [{"Seconds_Behind_Master": 3600}]), Conn(old, Exception(1227, "denied"))):
            self.assertEqual(self.state(conn)["state"], "late")
        self.assertEqual(self.state(Conn(old, [{"Seconds_Behind_Master": 0}]))["state"], "ok")

    def test_down_keeps_the_last_good_time_and_hides_the_cause(self):
        w = hiwin.Watch()
        good = self.state(Conn(ago(1)), w)["at"]
        out = self.state(Exception(2003, "Can't connect to secret-host"), w)
        self.assertEqual((out["state"], out["at"]), ("down", good))
        self.assertNotIn("secret-host", str(out) + self.printed)
        self.assertEqual(self.state(Conn(ago(1), Exception(2013, "lost")))["state"], "down")
        self.assertEqual(self.state(Conn(ago(1)), w)["state"], "ok")

    def test_many_screens_make_one_check_and_never_wait(self):
        w, calls = hiwin.Watch(), []

        def slow():
            calls.append(1)
            time.sleep(0.3)
            raise Exception(2003)

        with mock.patch.object(hiwin, "_connect", side_effect=slow):
            t = time.monotonic()
            for _ in range(50):
                self.assertEqual(w.view()["state"], "waiting")
            self.assertLess(time.monotonic() - t, 0.25)
            time.sleep(0.5)
            self.assertEqual(w.view()["state"], "down")
        self.assertEqual(len(calls), 1)

    def test_demo_and_off(self):
        with mock.patch.dict(os.environ, {"LINK_HIWIN_HOST": ""}):
            self.assertEqual(hiwin.Watch().view()["state"], "off")
        with mock.patch.dict(os.environ, {"LINK_HIWIN_HOST": "sample"}):
            self.assertTrue(self.state(Conn(ago(1)))["demo"])


if __name__ == "__main__":
    unittest.main()
