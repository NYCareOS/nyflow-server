"""Run: python3 -I -m unittest discover -s nyflow-link/tests (from the repo root)."""
import csv
import io
import sys
import unittest
from datetime import date
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "app"))
import er_period

TODAY = date(2026, 12, 30)


def shift(total=0, los=(), esi="ESI-3", delay=(), origin=True):
    out = {"counts": {"total": total, "closed": len(los), "open": total - len(los), "bound": total, "pending_bind": 0},
           "by_esi": {esi: total}, "by_disposition": {"discharge": len(los)},
           "los": {"completed_count": len(los), "avg_min": round(sum(los) / len(los)) if los else None,
                   "max_min": max(los, default=None), "over_2h_count": sum(m >= 120 for m in los), "open_over_2h_count": 0},
           "delay_reasons": [{"code": c, "count": n} for c, n in delay]}
    if origin:
        out["by_origin"] = {"walk_in": total}
    return out


def day(iso, night=(), morning=(), afternoon=(), saved=True, **kw):
    los = {"night": list(night), "morning": list(morning), "afternoon": list(afternoon)}
    esi = kw.get("esi", "ESI-3")
    return {"day": iso, "los_minutes": {k: {esi: v} for k, v in los.items() if v} if saved else None, **{k: shift(len(v), v, **kw) for k, v in los.items()}}


class ResolveTest(unittest.TestCase):
    def test_periods(self):
        for kind, on, start, end, label in (
            ("week", "2026-12-30", "2026-12-28", "2027-01-03", "28 ธ.ค. 2569 – 3 ม.ค. 2570"),
            ("week", "2026-12-28", "2026-12-28", "2027-01-03", "28 ธ.ค. 2569 – 3 ม.ค. 2570"),
            ("week", "2026-12-27", "2026-12-21", "2026-12-27", "21 ธ.ค. 2569 – 27 ธ.ค. 2569"),
            ("month", "2024-02-29", "2024-02-01", "2024-02-29", "ก.พ. 2567"),
            ("month", "2026-12-01", "2026-12-01", "2026-12-31", "ธ.ค. 2569"),
            ("quarter", "2026-12-30", "2026-10-01", "2026-12-31", "ไตรมาส 1 ปีงบประมาณ 2570 (ต.ค. 2569 – ธ.ค. 2569)"),
            ("quarter", "2026-01-01", "2026-01-01", "2026-03-31", "ไตรมาส 2 ปีงบประมาณ 2569 (ม.ค. 2569 – มี.ค. 2569)"),
            ("quarter", "2026-06-30", "2026-04-01", "2026-06-30", "ไตรมาส 3 ปีงบประมาณ 2569 (เม.ย. 2569 – มิ.ย. 2569)"),
            ("quarter", "2026-09-30", "2026-07-01", "2026-09-30", "ไตรมาส 4 ปีงบประมาณ 2569 (ก.ค. 2569 – ก.ย. 2569)"),
            ("fiscal", "2026-09-30", "2025-10-01", "2026-09-30", "ปีงบประมาณ 2569 (ต.ค. 2568 – ก.ย. 2569)"),
            ("fiscal", "2026-10-01", "2026-10-01", "2027-09-30", "ปีงบประมาณ 2570 (ต.ค. 2569 – ก.ย. 2570)"),
            ("year", "2026-01-01", "2026-01-01", "2026-12-31", "ปี พ.ศ. 2569 (ม.ค. 2569 – ธ.ค. 2569)")):
            p = er_period.resolve(kind, on, TODAY)
            self.assertEqual((p["from"], p["to"], p["label"]), (start, end, label), (kind, on))

    def test_unfinished_period_stops_today(self):
        p = er_period.resolve("month", "2026-12-05", TODAY)
        self.assertEqual((p["until"], p["days"], p["complete"]), ("2026-12-30", 30, False))
        self.assertTrue(er_period.resolve("month", "2026-11-05", TODAY)["complete"])
        self.assertFalse(er_period.resolve("month", "2026-12-05", date(2026, 12, 31))["complete"])

    def test_bad_input(self):
        for kind, on in (("day", "2026-12-30"), ("", "2026-12-30"), ("week", "2026-02-30"), ("week", "30/12/2026"),
                         ("week", "20261230"), ("month", "2569-12-01"), ("year", "0001-01-01"), ("year", "9999-12-31"), ("month", "2027-01-01")):
            with self.assertRaises(er_period.PeriodError, msg=(kind, on)):
                er_period.resolve(kind, on, TODAY)


class ReportTest(unittest.TestCase):
    def make(self, days, kind="month", on="2026-11-10", shift_="all"):
        return er_period.report(er_period.resolve(kind, on, TODAY), days, shift_)

    def test_median_comes_from_every_case_not_from_daily_medians(self):
        r = self.make([day("2026-11-01", morning=[10, 10, 10]), day("2026-11-02", night=[200], afternoon=[101])])
        self.assertEqual((r["los"]["median_min"], r["los"]["avg_min"], r["los"]["max_min"], r["los"]["over_2h_count"]), (10, 66, 200, 1))
        self.assertEqual([s["counts"]["total"] for s in r["by_shift"]], [1, 3, 1])
        self.assertEqual(self.make([day("2026-11-01", morning=[10, 11])])["los"]["median_min"], 11)  # 10.5 rounds up, as PostgreSQL does

    def test_median_is_blank_when_a_day_lost_its_minutes(self):
        r = self.make([day("2026-11-01", morning=[10, 20]), day("2026-11-02", morning=[60], saved=False)])
        self.assertIsNone(r["los"]["median_min"])
        self.assertTrue(r["los"]["median_lost"])
        self.assertEqual(r["los"]["avg_min"], 30)
        self.assertEqual(r["breakdown"][0]["los"]["median_min"], 15)
        empty = self.make([day("2026-11-01", morning=[10]), day("2026-11-02", saved=False)])
        self.assertEqual((empty["los"]["median_min"], empty["los"]["median_lost"]), (10, False))

    def test_time_per_esi(self):
        days = [day("2026-11-01", morning=[10, 130]), day("2026-11-02", night=[40], esi="ESI-1"), day("2026-11-03", morning=[31, 20])]
        got = {x["key"]: (x["total"], x["completed_count"], x["median_min"], x["avg_min"], x["max_min"], x["over_2h_count"]) for x in self.make(days)["esi_los"]}
        self.assertEqual(got["ESI-1"], (1, 1, 40, 40, 40, 0))
        self.assertEqual(got["ESI-3"], (4, 4, 26, 48, 130, 1))
        self.assertEqual((list(got), got["ESI-5"]), (list(er_period.ESIS), (0, 0, None, None, None, 0)))
        self.assertEqual(self.make(days, shift_="morning")["esi_los"][0]["total"], 0)
        self.assertIsNone(self.make([*days, day("2026-11-04", morning=[60], saved=False)])["esi_los"])

    def test_time_per_esi_of_one_day(self):
        minutes = {"night": {"ESI-3": [5]}, "morning": {"ESI-3": [50, 60]}}
        whole = er_period.day_esi_los({**shift(3, [5, 50, 60]), "shift": "all"}, minutes)[2]
        self.assertEqual((whole["total"], whole["median_min"]), (3, 50))
        self.assertEqual(er_period.day_esi_los({**shift(2, [50, 60]), "shift": "morning"}, minutes)[2]["median_min"], 55)
        self.assertIsNone(er_period.day_esi_los({**shift(1, [5]), "shift": "all"}, None))

    def test_triage_time_per_esi(self):
        cell = lambda minutes, before=0, elsewhere=0: {"minutes": minutes, "before": before, "elsewhere": elsewhere}
        a = {**day("2026-11-01", night=[9], morning=[9] * 5), "triage_minutes": {"night": {"ESI-3": cell([12])}, "morning": {"ESI-3": cell([0, 0, 6], 1, 1)}}}
        b = {**day("2026-11-02", morning=[9], esi="ESI-1"), "triage_minutes": {"morning": {"ESI-1": cell([5])}}}
        rows = {x["key"]: tuple(x.values())[2:] for x in self.make([a, b])["esi_triage"]}
        self.assertEqual(rows["ESI-3"], (6, 4, 3, 12, 2, 3, 1, 1, 1))  # total, measured, median, max, <=5, <=10, before, elsewhere, no time
        self.assertEqual(rows["all"], (7, 5, 5, 12, 3, 4, 1, 1, 1))
        self.assertEqual(rows["ESI-5"], (0, 0, None, None, 0, 0, 0, 0, 0))
        self.assertEqual(self.make([a, b], shift_="night")["esi_triage"][-1]["measured"], 1)
        one = er_period.day_esi_triage({**a["morning"], "shift": "morning"}, a["triage_minutes"])
        self.assertEqual((one[2]["total"], one[2]["median_min"], one[-1]["no_time"]), (5, 0, 1))

        lost = {**day("2026-11-03", morning=[9]), "triage_minutes": None}
        r = self.make([a, lost])
        self.assertIsNone(r["esi_triage"])
        self.assertIn("เวลารอคัดแยก", er_period.csv_text(r, {}, {}))
        self.assertIsNone(er_period.day_esi_triage({**lost["morning"], "shift": "all"}, None))
        self.assertEqual(self.make([a, lost], shift_="night")["esi_triage"][2]["measured"], 1)  # the lost day has no night case

    def test_every_day_or_month_is_listed(self):
        r = self.make([day("2026-11-03", morning=[5])])
        self.assertEqual((len(r["breakdown"]), r["period"]["days_with_cases"], r["breakdown"][0]["counts"]["total"]), (30, 1, 0))
        y = self.make([day("2025-10-03", morning=[5]), day("2026-09-30", night=[7])], "fiscal", "2026-02-01")
        self.assertEqual([b["label"] for b in y["breakdown"]][::11], ["ต.ค. 2568", "ก.ย. 2569"])
        self.assertEqual([b["counts"]["total"] for b in y["breakdown"]], [1] + [0] * 10 + [1])

    def test_origin_gap_is_reported(self):
        r = self.make([day("2026-11-01", morning=[5]), day("2026-11-02", morning=[5, 6], origin=False)])
        self.assertEqual((r["by_origin"], r["origin_missing"]), ({"walk_in": 1}, 2))

    def test_no_cases(self):
        r = self.make([])
        self.assertEqual((r["counts"]["total"], r["los"]["median_min"], r["los"]["avg_min"], r["los"]["max_min"]), (0, None, None, None))
        self.assertNotIn("by_origin", r)

    def test_shift_filter(self):
        r = self.make([day("2026-11-01", night=[5], morning=[50, 60])], shift_="morning")
        self.assertEqual((r["counts"]["total"], r["los"]["median_min"]), (2, 55))
        self.assertNotIn("by_shift", r)
        with self.assertRaises(er_period.PeriodError):
            self.make([], shift_="x")

    def test_csv(self):
        r = self.make([day("2026-11-01", night=[5], morning=[50, 130], delay=[("wait_bed", 1)])])
        text = er_period.csv_text(r, {"walk_in": "มาเอง"}, {"wait_bed": 'รอ "เตียง"'})
        self.assertTrue(text.startswith("\ufeff"))
        rows = list(csv.reader(io.StringIO(text[1:])))
        by = {row[0]: row[1:] for row in rows if row}
        self.assertEqual(by["หัวข้อ"], ["รวมทั้งวัน", "เวรดึก", "เวรเช้า", "เวรบ่าย"])
        self.assertEqual(by["ผู้รับบริการ ER ทั้งหมด"], ["3", "1", "2", "0"])
        self.assertEqual(by["LOS มัธยฐาน (นาที)"], ["50", "5", "90", ""])
        self.assertEqual(by['สาเหตุเกิน 2 ชม.: รอ "เตียง"'], ["3", "1", "1", "1"])
        self.assertIn(["ESI-3", "3", "3", "50", "62", "130", "1"], rows)
        head = next(i for i, row in enumerate(rows) if row and row[0] == "วันที่")
        self.assertEqual(len(rows) - head - 1, 30)
        self.assertEqual({len(row) for row in rows[head:]}, {len(rows[head])})


if __name__ == "__main__":
    unittest.main()
