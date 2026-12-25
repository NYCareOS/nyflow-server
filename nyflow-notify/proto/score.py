#!/usr/bin/env python3
"""เทียบเฉลยกับข้อความที่ปลายทาง LINE ปลอมได้รับจริง (ไม่ใช่กับคิวส่ง)
python3 proto/score.py <ชุด> [--rows]   ออก 0 เสมอ เว้นแต่ใช้ --must-pass"""
import json, pathlib, sys, re
from collections import Counter
here = pathlib.Path(__file__).resolve().parent
KEY = {d["id"]: d for d in json.loads((here / "answer-key.json").read_text()) + json.loads((here / "scenarios-extra.json").read_text())["key"]}
sec = lambda t: sum(int(x) * m for x, m in zip((t + ":00").split(":")[:3], (3600, 60, 1)))
CAT = ("ถูก", "พลาด", "เกิน", "ช้า", "ซ้ำ")

def match(expected, got):
    """คืน (ผลต่อข้อเฉลย, ข้อความที่เกิน)"""
    left, rows = list(got), []
    for e in expected:
        lo, hi = sec(e["earliest"]), sec(e["latest"]) + 59
        c = [g for g in left if (g["to"], g["type"]) == (e["who"], e["what"]) and sec(g["at"]) >= lo]
        if not c: rows.append((e, "พลาด", None)); continue
        g = c[0]; left.remove(g)
        if e["who"] == "BRIEF" and not re.search(r"เตียงใช้งาน: (ราว )?\d+/\d+|เตียง: \D*\d+ (จาก \d+ )?เตียง", g["text"]): v = "พลาด"  # ส่งแต่ไม่มีตัวเลข = ไม่ได้สรุป
        else: v = "ถูก" if sec(g["at"]) <= hi else "ช้า"
        rows.append((e, v, g))
    return rows, left

def score(name, day):
    r = json.loads((here / "out" / name / f"{day}.json").read_text()); k = KEY[day]
    by = {(o["to"], o["text"]): o for o in r["outbox"]}
    msgs = []
    for m in r["line"]:
        o = by.get((m["to"], m["text"]))
        t = o["type"] if o else "SILENT" if "ไม่มีสัญญาณ" in m["text"] else "BACK" if "กลับมาส่งสัญญาณ" in m["text"] else "?"
        msgs.append({**m, "type": t, "key": o["key"] if o else m["text"]})
    n = Counter(m["key"] for m in msgs); dup = sum(c - 1 for c in n.values()) + r["replayed"]
    seen, uniq = set(), []
    for m in msgs:
        if m["key"] not in seen: seen.add(m["key"]); uniq.append(m)
    rem = [m for m in uniq if m["type"] == "REMINDER"]; back = [m for m in uniq if m["type"] == "BACK"]
    rows, extra = match(k["line"], [m for m in uniq if m["type"] not in ("REMINDER", "BACK")])
    diary = [{"to": o["to"], "type": o["type"], "at": o["at"], "text": o["text"]} for o in r["outbox"] if o["dry_run"]]
    drows, dextra = match(k["diary"], [d for d in diary if d["type"] != "REMINDER"])
    c = Counter(v for _, v, _ in rows + drows); c["เกิน"] = len(extra) + len(dextra); c["ซ้ำ"] = dup
    # คิวส่ง เทียบ ปลายทาง
    recv = Counter(m["key"] for m in msgs); q = Counter()
    for o in r["outbox"]: q[(o["state"], min(recv[o["key"]], 2))] += 1
    # สิ่งที่ห้ามเกิดในคิว
    broken = [f"{s} แต่ถึง {g} ครั้ง" for (s, g), _ in q.items() if (s == "ACCEPTED_BY_PROVIDER" and g != 1) or (s in ("DEAD_LETTER", "FAILED", "SIMULATED", "CANCELLED") and g)]
    if k["trial"] and any(o["state"] != "SIMULATED" for o in r["outbox"]): broken.append("แถวทดลองไม่ใช่ SIMULATED")
    if sum(i["rule"] == "INS-001" for i in r["incidents"]) > 1: broken.append("สรุปเช้าเกิน 1 เหตุการณ์")
    if r["errors"]: broken.append(f"error {len(r['errors'])}: {r['errors'][0]}")
    return dict(day=day, name=k["name"], c=c, rows=rows, drows=drows, extra=extra, dextra=dextra, rem=len(rem) + sum(d["type"] == "REMINDER" for d in diary), back=len(back), q=q, broken=broken, total=len(msgs), want=k["line_count"], wantdiary=len(k["diary"]))

def table(name, days=None):
    return [score(name, d) for d in KEY if (here / "out" / name / f"{d}.json").exists() and (not days or d in days)]

if __name__ == "__main__":
    name = sys.argv[1]; T = table(name); tot = Counter()
    print("วัน  เฉลย | " + " ".join(CAT) + " | เตือนซ้ำ แจ้งกลับ รวมถึงLINE | คิว(สถานะ:ถึงจริง)")
    for s in T:
        tot.update(s["c"]); tot["rem"] += s["rem"]; tot["all"] += s["total"]
        print(f"{s['day']} {s['want'] + s['wantdiary']:>4}  |  " + "    ".join(str(s["c"][x]) for x in CAT) + f"  | {s['rem']:>4} {s['back']:>4} {s['total']:>6} | " + ", ".join(f"{a[:8]}:{g}x{n}" for (a, g), n in s["q"].items()) + ("  !! " + "; ".join(s["broken"]) if s["broken"] else ""))
        if "--rows" in sys.argv:
            for e, v, g in s["rows"] + s["drows"]:
                if v != "ถูก": print(f"      {v}: {e['who']} {e['what']} {e['earliest']}-{e['latest']} {e['why']}" + (f" (ถึง {g['at']})" if g else ""))
            for g in s["extra"] + s["dextra"]: print(f"      เกิน: {g['at']} {g['to']} {g['type']}")
    print("รวม", {x: tot[x] for x in CAT}, "เตือนซ้ำ", tot["rem"], "ถึง LINE ทั้งหมด", tot["all"])
    if "--must-pass" in sys.argv and (tot["พลาด"] + tot["เกิน"] + tot["ช้า"] + tot["ซ้ำ"] or any(s["broken"] for s in T)): sys.exit(1)
