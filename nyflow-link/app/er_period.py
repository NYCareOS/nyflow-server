"""ER summary for a week, month, quarter or year: which days it covers, the totals, and the CSV rows."""
from datetime import date, timedelta
from statistics import median

KINDS = ("week", "month", "quarter", "fiscal", "year")
SHIFTS = {"night": "เวรดึก", "morning": "เวรเช้า", "afternoon": "เวรบ่าย"}
MONTHS = ("ม.ค.", "ก.พ.", "มี.ค.", "เม.ย.", "พ.ค.", "มิ.ย.", "ก.ค.", "ส.ค.", "ก.ย.", "ต.ค.", "พ.ย.", "ธ.ค.")
FIRST_DAY = date(2020, 1, 1)
COUNTS = ("total", "closed", "open", "bound", "pending_bind")
ESIS = ("ESI-1", "ESI-2", "ESI-3", "ESI-4", "ESI-5", "unassigned")
DISPOSITIONS = {"discharge": "กลับบ้าน (D/C)", "admit": "Admit", "refer": "Refer", "opd": "OPD / คลินิกอื่น",
                "lwbs": "กลับก่อนตรวจ", "dead": "เสียชีวิต", "other": "จำหน่ายแบบอื่นๆ"}


class PeriodError(ValueError):
    """The message is shown to the user."""


def _month(year: int, month: int) -> date:
    """First day of a month; month may run past 12."""
    return date(year + (month - 1) // 12, (month - 1) % 12 + 1, 1)


def _day(d: date) -> str:
    return f"{d.day} {MONTHS[d.month - 1]} {d.year + 543}"


def _mon(d: date) -> str:
    return f"{MONTHS[d.month - 1]} {d.year + 543}"


def resolve(kind: str, day: str, today: date) -> dict:
    """The period that contains `day`. Weeks run Monday to Sunday, as in NYFlow Insight. Quarters follow the Thai fiscal year (Oct-Sep)."""
    if kind not in KINDS:
        raise PeriodError("เลือกช่วงเป็นรายสัปดาห์ เดือน ไตรมาส หรือปี")
    try:
        d = date.fromisoformat(day) if len(day) == 10 else None
    except ValueError:
        d = None
    if d is None:
        raise PeriodError("รูปแบบวันที่ไม่ถูกต้อง (YYYY-MM-DD)")
    if not FIRST_DAY <= d <= today + timedelta(days=366):
        raise PeriodError("เลือกวันที่ตั้งแต่ปี 2563 ถึงปัจจุบัน")
    fiscal = d.year + (d.month >= 10)
    if kind == "week":
        start = d - timedelta(days=d.weekday())
        end = start + timedelta(days=6)
        label = f"{_day(start)} – {_day(end)}"
    else:
        start, months = {"month": (_month(d.year, d.month), 1),
                         "quarter": (_month(d.year, (d.month - 1) // 3 * 3 + 1), 3),
                         "fiscal": (_month(fiscal - 1, 10), 12),
                         "year": (_month(d.year, 1), 12)}[kind]
        end = _month(start.year, start.month + months) - timedelta(days=1)
        span = f"{_mon(start)} – {_mon(end)}"
        label = {"month": _mon(start),
                 "quarter": f"ไตรมาส {(start.month + 2) % 12 // 3 + 1} ปีงบประมาณ {fiscal + 543} ({span})",
                 "fiscal": f"ปีงบประมาณ {fiscal + 543} ({span})",
                 "year": f"ปี พ.ศ. {d.year + 543} ({span})"}[kind]
    if start > today:
        raise PeriodError("ยังไม่ถึงช่วงเวลานี้")
    until = min(end, today)
    return {"kind": kind, "label": label, "from": start.isoformat(), "to": end.isoformat(), "until": until.isoformat(),
            "days": (until - start).days + 1, "complete": end < today}


def esi_los(parts: list) -> list | None:
    """Time in ER per ESI level, from the (summary, los minutes) pairs of one or more shifts. None if a day lost its minutes."""
    if any(los is None and s["los"]["completed_count"] for s, los in parts):
        return None
    out = []
    for k in ESIS:
        m = [x for _, los in parts for x in (los or {}).get(k, [])]
        out.append({"key": k, "label": "ยังไม่ระบุ ESI" if k == "unassigned" else k,
                    "total": sum(s["by_esi"].get(k, 0) for s, _ in parts), "completed_count": len(m),
                    "median_min": int(median(m) + .5) if m else None, "avg_min": int(sum(m) / len(m) + .5) if m else None,
                    "max_min": max(m, default=None), "over_2h_count": sum(x >= 120 for x in m)})
    return out


def day_esi_los(summary: dict, minutes: dict | None) -> list | None:
    """The same table for the daily page, which reads one summary for the whole day or one shift."""
    if minutes is None:
        return esi_los([(summary, None)])
    shifts = SHIFTS if summary["shift"] == "all" else [summary["shift"]]
    return esi_los([(summary, {k: [m for s in shifts for m in minutes.get(s, {}).get(k, [])] for k in ESIS})])


def esi_rows(rows: list | None) -> list:
    """CSV lines of the ESI table."""
    if rows is None:
        return [["เวลาอยู่ใน ER แยกตาม ESI", "ไม่มีข้อมูล เพราะบางวันถูกลบรายละเอียดไปก่อนระบบเริ่มเก็บเวลา"]]
    return [["เวลาอยู่ใน ER แยกตาม ESI", "ผู้รับบริการ", "จำหน่ายแล้ว", "LOS มัธยฐาน (นาที)", "LOS เฉลี่ย (นาที)", "LOS สูงสุด (นาที)", "จำหน่ายออกเกิน 2 ชม."],
            *([r["label"], *("" if r[k] is None else r[k] for k in ("total", "completed_count", "median_min", "avg_min", "max_min", "over_2h_count"))]
              for r in rows)]


def esi_triage(summaries: list, cells: list | None) -> list | None:
    """HiWin registration to first ESI per level, with a total row. `cells` come from app.er_day_triage; None if a day lost them."""
    if cells is None:
        return None
    out = []
    for k, label in (*((k, "ยังไม่ระบุ ESI" if k == "unassigned" else k) for k in ESIS), ("all", "รวม")):
        keys = ESIS if k == "all" else (k,)
        got = [c[x] for c in cells for x in keys if x in c]
        m = [v for c in got for v in c["minutes"]]
        n = sum(s["by_esi"].get(x, 0) for s in summaries for x in keys)
        elsewhere = sum(c["elsewhere"] for c in got)
        out.append({"key": k, "label": label, "total": n, "measured": len(m), "median_min": int(median(m) + .5) if m else None,
                    "max_min": max(m, default=None), "le5": sum(v <= 5 for v in m), "le10": sum(v <= 10 for v in m),
                    "before": sum(c["before"] for c in got), "elsewhere": elsewhere, "no_time": n - len(m) - elsewhere})
    return out


def day_esi_triage(summary: dict, triage: dict | None) -> list | None:
    """The same table for the daily page."""
    if triage is None:
        return esi_triage([summary], None if summary["counts"]["total"] else [])
    return esi_triage([summary], [triage.get(s, {}) for s in (SHIFTS if summary["shift"] == "all" else [summary["shift"]])])


def triage_rows(rows: list | None) -> list:
    """CSV lines of the triage table."""
    title = "เวลารอคัดแยกแยกตาม ESI (ลงทะเบียน HiWin ถึงบันทึก ESI ครั้งแรก)"
    if rows is None:
        return [[title, "ไม่มีข้อมูล เพราะบางวันถูกลบรายละเอียดไปก่อนระบบเริ่มเก็บเวลา"]]
    return [[title, "ผู้รับบริการ", "วัดเวลาได้", "มัธยฐาน (นาที)", "สูงสุด (นาที)", "ไม่เกิน 5 นาที", "ไม่เกิน 10 นาที",
             "คัดแยกก่อนลงทะเบียน (นับเป็น 0 นาที)", "ลงทะเบียนที่จุดอื่น (ไม่นับ)", "ไม่มีเวลาให้คิด"],
            *([r["label"], *("" if r[k] is None else r[k] for k in
               ("total", "measured", "median_min", "max_min", "le5", "le10", "before", "elsewhere", "no_time"))] for r in rows)]


def total(parts: list) -> dict:
    """Add up (summary, los minutes or None) pairs. The median needs every case, so it stays None if one day lost its minutes."""
    out = {"counts": dict.fromkeys(COUNTS, 0), "by_esi": dict.fromkeys(ESIS, 0), "by_disposition": dict.fromkeys(DISPOSITIONS, 0)}
    origin, delay, minutes = {}, {}, []
    done = over = open_over = 0
    minute_sum, longest, exact, origin_missing = 0.0, None, True, 0
    for s, los in parts:
        for group, into in out.items():
            for k in into:
                into[k] += s[group].get(k, 0)
        if "by_origin" in s:
            for k, n in s["by_origin"].items():
                origin[k] = origin.get(k, 0) + n
        else:
            origin_missing += s["counts"]["total"]
        for r in s.get("delay_reasons") or []:
            delay[r["code"]] = delay.get(r["code"], 0) + r["count"]
        x = s["los"]
        done += x["completed_count"]
        over += x["over_2h_count"]
        open_over += x["open_over_2h_count"]
        if x["completed_count"]:
            longest = max(longest or 0, x["max_min"])
            if los is None:
                exact = False
                minute_sum += x["avg_min"] * x["completed_count"]
            else:
                case_minutes = [m for group in los.values() for m in group]
                minutes += case_minutes
                minute_sum += sum(case_minutes)
    if origin:
        out["by_origin"] = origin
    out["origin_missing"] = origin_missing
    out["los"] = {"completed_count": done, "median_min": int(median(minutes) + .5) if exact and minutes else None,
                  "avg_min": int(minute_sum / done + .5) if done else None, "max_min": longest,
                  "over_2h_count": over, "open_over_2h_count": open_over, "median_lost": not exact}
    out["delay_reasons"] = [{"code": c, "count": n} for c, n in sorted(delay.items(), key=lambda i: (-i[1], i[0]))]
    return out


def report(period: dict, days: list, shift: str = "all") -> dict:
    if shift != "all" and shift not in SHIFTS:
        raise PeriodError("เลือกเวรไม่ถูกต้อง")
    chosen = list(SHIFTS) if shift == "all" else [shift]

    def parts(rows, shifts):
        return [(d[s], None if d.get("los_minutes") is None else d["los_minutes"].get(s, {})) for d in rows for s in shifts]

    def triage():
        if any(d.get("triage_minutes") is None and d[s]["counts"]["total"] for d in days for s in chosen):
            return None
        return esi_triage([d[s] for d in days for s in chosen], [(d.get("triage_minutes") or {}).get(s, {}) for d in days for s in chosen])

    def busy(rows):
        return sum(any(d[s]["counts"]["total"] for s in chosen) for d in rows)

    by_month = period["kind"] in ("quarter", "fiscal", "year")
    groups = {}
    for d in days:
        groups.setdefault(d["day"][:7] if by_month else d["day"], []).append(d)
    first, until = date.fromisoformat(period["from"]), date.fromisoformat(period["until"])
    keys, d = [], first
    while d <= until:  # days or months without a case are listed too, so a gap is visible
        keys.append(d.isoformat()[:7] if by_month else d.isoformat())
        d = _month(d.year, d.month + 1) if by_month else d + timedelta(days=1)
    breakdown = []
    for k in keys:
        at = date.fromisoformat(k + "-01" if by_month else k)
        breakdown.append({"key": k, "label": _mon(at) if by_month else _day(at), "days_with_cases": busy(groups.get(k, [])),
                          **total(parts(groups.get(k, []), chosen))})
    out = {"ok": True, "period": {**period, "days_with_cases": busy(days), "by": "month" if by_month else "day"},
           "shift": shift, **total(parts(days, chosen)), "esi_los": esi_los(parts(days, chosen)), "esi_triage": triage(), "breakdown": breakdown}
    if shift == "all":
        out["by_shift"] = [{"key": s, "label": label, **total(parts(days, [s]))} for s, label in SHIFTS.items()]
    return out


def csv_text(res: dict, origins: dict, delays: dict) -> str:
    p = res["period"]
    cols = [res, *res.get("by_shift", [])]
    head = ["รวมทั้งวัน" if res["shift"] == "all" else SHIFTS[res["shift"]], *(c["label"] for c in cols[1:])]

    def line(label, get):
        return [label, *("" if get(c) is None else get(c) for c in cols)]

    rows = [["รายงานสรุป ER", p["label"]],
            ["ข้อมูลถึงวันที่", _day(date.fromisoformat(p["until"])) + ("" if p["complete"] else " (ยังไม่ครบช่วง)")],
            ["วันที่มีเคสในระบบ", f"{p['days_with_cases']} จาก {p['days']} วัน"], [],
            ["หัวข้อ", *head]]
    for k, label in zip(COUNTS, ("ผู้รับบริการ ER ทั้งหมด", "จำหน่ายแล้ว", "ค้างใน ER", "ผูก VN แล้ว", "รอผูก VN")):
        rows.append(line(label, lambda c: c["counts"][k]))
    for k in ESIS:
        rows.append(line("ยังไม่ระบุ ESI" if k == "unassigned" else k, lambda c: c["by_esi"][k]))
    for k, label in DISPOSITIONS.items():
        rows.append(line(label, lambda c: c["by_disposition"][k]))
    if "by_origin" in res:
        for k, label in origins.items():
            rows.append(line(f"ส่งมาจาก: {label}", lambda c: c.get("by_origin", {}).get(k, 0)))
    if res["origin_missing"]:
        rows.append(line("ส่งมาจาก: วันที่ยังไม่เก็บข้อมูลนี้", lambda c: c["origin_missing"]))
    for k, label in (("median_min", "LOS มัธยฐาน (นาที)"), ("avg_min", "LOS เฉลี่ย (นาที)"), ("max_min", "LOS สูงสุด (นาที)"),
                     ("over_2h_count", "จำหน่ายออกเกิน 2 ชม. (ราย)"), ("open_over_2h_count", "ค้างใน ER เกิน 2 ชม. (ราย)")):
        rows.append(line(label, lambda c: c["los"][k]))
    for r in res["delay_reasons"]:
        rows.append(line(f"สาเหตุเกิน 2 ชม.: {delays.get(r['code'], r['code'])}",
                         lambda c: next((x["count"] for x in c["delay_reasons"] if x["code"] == r["code"]), 0)))
    rows += [[], *esi_rows(res["esi_los"]), [], *triage_rows(res["esi_triage"])]
    rows += [[], ["เดือน" if p["by"] == "month" else "วันที่", "วันที่มีเคส", "ผู้รับบริการ", *ESIS[:5], "ยังไม่ระบุ ESI",
                  *DISPOSITIONS.values(), "LOS มัธยฐาน (นาที)", "LOS เฉลี่ย (นาที)", "จำหน่ายออกเกิน 2 ชม."]]
    for b in res["breakdown"]:
        x = b["los"]
        rows.append([b["label"], b["days_with_cases"], b["counts"]["total"], *(b["by_esi"][k] for k in ESIS),
                     *(b["by_disposition"][k] for k in DISPOSITIONS),
                     *("" if v is None else v for v in (x["median_min"], x["avg_min"])), x["over_2h_count"]])
    return "\ufeff" + "".join(",".join('"' + str(v).replace('"', '""') + '"' for v in r) + "\r\n" for r in rows)
