"""Run: python3 -I -m unittest discover -s nyflow-link/tests (from the repo root)."""
import re
import unittest
from pathlib import Path

APP = Path(__file__).resolve().parents[1] / "app"


class OneDoorTest(unittest.TestCase):
    def test_every_connection_has_the_time_limits(self):
        for f in APP.glob("*.py"):
            if f.name != "db.py":
                self.assertIsNone(re.search(r"\bpsycopg\.connect\(", f.read_text(encoding="utf-8")),
                                  f"{f.name}: use db.connect(), or a cut connection can hold a patient's card for hours")
