"""Run: python3 -I -m unittest discover -s nyflow-link/tests (from the repo root)."""
import re
import sys
import unittest
from pathlib import Path
from urllib.parse import urlencode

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

    def test_er_searches_hn_but_cannot_use_the_registration_desk(self):
        self.assertEqual(linkauth.required_point("/api/lookup"), "any", "both points search HN, never without a code")
        for path in ("/", "/api/bind", "/api/correct"):
            self.assertEqual(linkauth.required_point(path), "reg", path)

    def test_every_request_of_a_page_is_open_to_its_point(self):
        app = Path(linkauth.__file__).parent
        calls = {"er": [re.findall(r"""['"`](/api/[\w/-]+)""", (app / f).read_text(encoding="utf-8"))
                        for f in ("triage.html", "summary.html", "staff.html")],
                 # the registration page is a string inside server.py: its own calls are the fetch() ones
                 "reg": [re.findall(r"fetch\('(/api/[\w/-]+)", (app / "server.py").read_text(encoding="utf-8"))]}
        for point, pages in calls.items():
            for paths in pages:
                self.assertTrue(paths, "no request found: the pattern no longer fits the page")
                blocked = sorted({p for p in paths if linkauth.required_point(p) not in (None, "any", point)})
                self.assertEqual(blocked, [], f"{point} page calls what its own code cannot open")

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
        env = {"BRIDGE_TOKEN": "a-real-bridge-token", "LINK_CODE_ER": "11112222", "LINK_CODE_REG": "33334444",
               "LINK_ALLOWED_IPS": "192.168.10.21", "LINK_GATEWAY_KEY": "k" * 48, "LINK_REQUIRE_HTTPS": "true"}

        def bad(real=True, demo=False, sample=False, **change):
            return linkauth.LinkAuth({**env, **change}).problems(real_hiwin=real, demo=demo, sample=sample)

        self.assertEqual(bad(), [])
        for change in ({"BRIDGE_TOKEN": ""}, {"LINK_CODE_ER": ""}, {"LINK_ALLOWED_IPS": ""}, {"LINK_REQUIRE_HTTPS": ""},
                       {"LINK_GATEWAY_KEY": ""}, {"LINK_REQUIRE_HTTPS": "yes"}):
            self.assertTrue(bad(**change), change)
        self.assertTrue(bad(demo=True))
        # an install on the bundled synthetic HiWin keeps working over HTTP after an update
        self.assertEqual(bad(sample=True, LINK_REQUIRE_HTTPS="", LINK_GATEWAY_KEY=""), [])
        # no codes: demo mode only
        self.assertEqual(linkauth.LinkAuth({}).problems(real_hiwin=False, demo=True), [])
        self.assertTrue(linkauth.LinkAuth({}).problems(real_hiwin=False, demo=False))

    def test_gateway_address_needs_the_key(self):
        a = linkauth.LinkAuth({"LINK_GATEWAY_KEY": "k" * 48})
        forged = {"X-Real-IP": "192.168.10.21"}
        self.assertEqual(a.client("172.20.0.9", forged), ("172.20.0.9", False))
        self.assertEqual(a.client("172.20.0.9", {**forged, "X-NYFlow-Gateway": "wrong"}), ("172.20.0.9", False))
        self.assertEqual(a.client("172.20.0.9", {**forged, "X-NYFlow-Gateway": "k" * 48}), ("192.168.10.21", True))
        self.assertEqual(linkauth.LinkAuth({}).client("172.20.0.9", {**forged, "X-NYFlow-Gateway": ""}), ("172.20.0.9", False))
        self.assertIn("; Secure", a.cookie_header("er", True))
        self.assertNotIn("Secure", a.cookie_header("er"))

    def test_next_redirect_stays_on_site(self):
        self.assertEqual(linkauth.safe_next("/triage?ws=1"), "/triage?ws=1")
        self.assertEqual(linkauth.safe_next("//evil.example"), "")
        self.assertEqual(linkauth.safe_next("https://evil.example"), "")
        # browsers drop tabs and line breaks from a URL, so "/<tab>/host" would leave the site
        for ch in ("\t", "\r", "\n", "\x00", "\x7f", "\u2028", "ก"):
            self.assertEqual(linkauth.safe_next(f"/{ch}/evil.example"), "", repr(ch))
            self.assertEqual(linkauth.parse_login_form(urlencode({"code": "1", "next": f"/triage{ch}x"}).encode()), ("1", ""), repr(ch))
        self.assertEqual(linkauth.safe_next("/triage?q=%E0%B8%81&ws=1"), "/triage?q=%E0%B8%81&ws=1")


if __name__ == "__main__":
    unittest.main()
