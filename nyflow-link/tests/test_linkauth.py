"""Run: python3 -I -m unittest discover -s nyflow-link/tests (from the repo root)."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "app"))
import linkauth  # noqa: E402

ENV = {"LINK_CODE_ER": "11112222", "LINK_CODE_REG": "33334444", "BRIDGE_TOKEN": "x" * 48,
       "LINK_ALLOWED_IPS": "192.168.10.21, 192.168.20.0/28"}


class Clock:
    t = 1_800_000_000.0

    def __call__(self):
        return self.t


class LinkAuthTest(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        self.auth = linkauth.LinkAuth(ENV, now=self.clock)

    def cookie(self, point):
        return self.auth.cookie_header(point).split(";")[0]

    def test_codes_open_only_their_own_point(self):
        self.assertEqual(self.auth.try_login("1.1.1.1", "11112222"), "er")
        self.assertEqual(self.auth.try_login("1.1.1.1", "33334444"), "reg")
        self.assertEqual(self.auth.point_from_cookie(self.cookie("er")), "er")
        self.assertEqual(linkauth.required_point("/triage"), "er")
        self.assertEqual(linkauth.required_point("/api/triage/depart"), "er")
        self.assertEqual(linkauth.required_point("/api/bind"), "reg")
        self.assertEqual(linkauth.required_point("/api/cards/toggle"), "any")
        self.assertIsNone(linkauth.required_point("/api/tap"))

    def test_cookie_cannot_be_forged_or_reused_after_expiry(self):
        good = self.cookie("reg")
        self.assertIsNone(self.auth.point_from_cookie(good.replace("nyl=reg", "nyl=er")))
        self.assertIsNone(self.auth.point_from_cookie(good[:-2] + "00"))
        other = linkauth.LinkAuth({**ENV, "LINK_CODE_ER": "99998888"}, now=self.clock)
        self.assertIsNone(other.point_from_cookie(good), "changing a code must log everyone out")
        self.clock.t += linkauth.TTL_S + 1
        self.assertIsNone(self.auth.point_from_cookie(good))

    def test_wrong_codes_lock_the_machine_for_five_minutes(self):
        for _ in range(linkauth.MAX_FAILS):
            self.assertEqual(self.auth.try_login("2.2.2.2", "000000"), "bad")
        self.assertEqual(self.auth.try_login("2.2.2.2", "11112222"), "locked")
        self.assertEqual(self.auth.try_login("3.3.3.3", "11112222"), "er")
        self.clock.t += linkauth.FAIL_WINDOW_S + 1
        self.assertEqual(self.auth.try_login("2.2.2.2", "11112222"), "er")

    def test_allowlist(self):
        self.assertTrue(self.auth.ip_allowed("192.168.10.21"))
        self.assertTrue(self.auth.ip_allowed("::ffff:192.168.20.5"))
        self.assertFalse(self.auth.ip_allowed("192.168.10.22"))
        self.assertTrue(linkauth.LinkAuth({}).ip_allowed("10.0.0.1"))

    def test_bridge_token(self):
        self.assertFalse(linkauth.bridge_token_ok("", ""))
        self.assertFalse(linkauth.bridge_token_ok("dev-bridge-token-change-me", "dev-bridge-token-change-me"))
        self.assertTrue(linkauth.bridge_token_ok("abc123secret", "abc123secret"))
        self.assertFalse(linkauth.bridge_token_ok("abc123secret", "abc123secreX"))

    def test_real_hiwin_refuses_unsafe_settings(self):
        self.assertEqual(self.auth.problems(real_hiwin=True, demo=False), [])
        bad = linkauth.LinkAuth({"BRIDGE_TOKEN": "", "LINK_ALLOWED_IPS": "nonsense"}).problems(real_hiwin=True, demo=True)
        self.assertEqual(len(bad), 5, bad)
        self.assertEqual(linkauth.LinkAuth({}).problems(real_hiwin=False, demo=True), [])

    def test_next_redirect_stays_on_site(self):
        self.assertEqual(linkauth.safe_next("/triage?ws=1"), "/triage?ws=1")
        self.assertEqual(linkauth.safe_next("//evil.example"), "")
        self.assertEqual(linkauth.safe_next("https://evil.example"), "")


if __name__ == "__main__":
    unittest.main()
