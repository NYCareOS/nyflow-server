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


class OriginApiTest(unittest.TestCase):
    def serve(self, today):
        srv = origin_api.make_server(KEY, today, 0)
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

    def test_database_down_says_nothing_else(self):
        def broken():
            raise RuntimeError("host=secret")
        self.assertEqual(self.get(self.serve(broken)), (503, {"ok": False}))
        self.assertEqual(self.get(self.serve(lambda: {"ok": False, "outcome": "DB"})), (503, {"ok": False}))


if __name__ == "__main__":
    unittest.main()
