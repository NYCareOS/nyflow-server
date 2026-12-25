"""Run: python3 -I -m unittest discover -s nyflow-link/tests (from the repo root)."""
import json
import sys
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "app"))
import origin_api

KEY = "k" * 40
SUMMARY = {"ok": True, "date": "2026-12-25", "hn": "000012345", "counts": {"total": 9},
           "by_origin": {"walk_in": 1, "opd": 2, "other_unit": 3, "other_hospital": 0, "unspecified": 3, "later": "private"}}

METRICS = {
    "ok": True,
    "from": "2026-12-25",
    "until": "2026-12-25",
    "purged_days": 0,
    "hn": "000012345",
    "secret_note": "must strip",
    "counts": {"total": 12, "closed": 10, "open": 2, "bound": 9, "pending_bind": 3, "extra": "bad"},
    "triage": {"n": 11, "med": 4, "p25": 2, "p75": 7, "p80": 8, "le5": 7, "le10": 10, "retro": 1, "staff": "nurse"},
    "los": {"n": 10, "med": 85, "p25": 45, "p75": 135, "p80": 150, "le240": 9, "over2h": 3, "over4h": 1, "open_over2h": 1},
    "by_esi": {
        k: {"n": 2 if k != "unassigned" else 2, "los": {"n": 2, "med": 60, "p25": 30, "p75": 90, "p80": 100, "hn": "x"}}
        for k in origin_api.ESIS
    },
    "by_disposition": {k: (5 if k == "discharge" else 1 if k != "dead" else 0) for k in origin_api.DISPOSITIONS},
    "by_origin": {"walk_in": 6, "opd": 3, "other_unit": 1, "other_hospital": 0, "unspecified": 2, "raw": "drop"},
    "delay_reasons": {k: (2 if k == "wait_lab_xray" else 1 if k == "wait_bed" else 0) for k in origin_api.DELAY_REASONS},
}


class OriginApiTest(unittest.TestCase):
    def serve(self, today, metrics=None, today_date=lambda: "2026-12-25"):
        srv = origin_api.make_server(KEY, today, 0, metrics=metrics, today_date=today_date)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        return srv.server_address[1]

    def get(self, port, path="/er-origin", auth="Bearer " + KEY):
        r = urllib.request.Request(f"http://127.0.0.1:{port}{path}", headers={"Authorization": auth})
        try:
            with urllib.request.urlopen(r, timeout=5) as x:
                return x.status, json.loads(x.read())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read())

    def test_key_format(self):
        self.assertEqual(origin_api.problems(""), [])
        self.assertEqual(origin_api.problems(KEY), [])
        for bad in ("short", "k" * 31, "k" * 129, "k" * 39 + " ", "ก" * 40):
            self.assertEqual(len(origin_api.problems(bad)), 1, bad)

    def test_empty_key_never_opens(self):
        self.assertFalse(origin_api.allowed("Bearer ", ""))
        self.assertFalse(origin_api.allowed(None, KEY))

    def test_only_the_five_numbers(self):
        port = self.serve(lambda: SUMMARY)
        self.assertEqual(self.get(port), (200, {"date": "2026-12-25", "by_origin": {
            "walk_in": 1, "opd": 2, "other_unit": 3, "other_hospital": 0, "unspecified": 3}}))
        self.assertEqual(self.get(port, auth="Bearer x"), (401, {"ok": False}))
        self.assertEqual(self.get(port, "/"), (404, {"ok": False}))
        self.assertEqual(self.get(port, "/er-metrics"), (404, {"ok": False}))

    def test_metrics_allowlist_and_range_validation(self):
        seen = []
        def metrics(f, u):
            seen.append((f, u))
            return {**METRICS, "from": f, "until": u}

        port = self.serve(lambda: SUMMARY, metrics=metrics)
        code, body = self.get(port, "/er-metrics")
        self.assertEqual(code, 200)
        self.assertEqual(seen[-1], ("2026-12-25", "2026-12-25"))
        self.assertNotIn("hn", body)
        self.assertNotIn("secret_note", body)
        self.assertNotIn("extra", body["counts"])
        self.assertNotIn("staff", body["triage"])
        self.assertNotIn("raw", body["by_origin"])
        self.assertNotIn("hn", body["by_esi"]["ESI-1"]["los"])
        self.assertEqual(body["triage"]["med"], 4)
        self.assertEqual(body["los"]["med"], 85)

        code, body = self.get(port, "/er-metrics?from=2026-12-01&until=2026-12-31")
        self.assertEqual(code, 200)
        self.assertEqual(seen[-1], ("2026-12-01", "2026-12-31"))

        for bad in (
            "/er-metrics?from=2026-12-25",
            "/er-metrics?from=2026-12-26&until=2026-12-25",
            "/er-metrics?from=2026-12-01&until=2027-01-01",
            "/er-metrics?from=2019-12-31&until=2019-12-31",
            "/er-metrics?from=2026-02-30&until=2026-02-30",
        ):
            self.assertEqual(self.get(port, bad), (400, {"ok": False}), bad)
        self.assertEqual(self.get(port, "/er-metrics", auth="Bearer wrong"), (401, {"ok": False}))

    def test_database_down_says_nothing_else(self):
        def broken(*_a):
            raise RuntimeError("host=secret")
        self.assertEqual(self.get(self.serve(broken)), (503, {"ok": False}))
        self.assertEqual(self.get(self.serve(lambda: {"ok": False, "outcome": "DB"})), (503, {"ok": False}))
        self.assertEqual(self.get(self.serve(lambda: SUMMARY, metrics=broken), "/er-metrics"), (503, {"ok": False}))
        self.assertEqual(self.get(self.serve(lambda: SUMMARY, metrics=lambda _f, _u: {"ok": False}), "/er-metrics"), (503, {"ok": False}))


if __name__ == "__main__":
    unittest.main()
