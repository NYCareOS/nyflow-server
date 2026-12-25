#!/usr/bin/env python3
"""เฉลย: คำนวณจากจำนวนเตียงจริงรายนาทีกับเหตุที่จำลองเท่านั้น ไม่อ่านโค้ดหรือผลของ Notify
ผลลัพธ์ต่อวัน: รายการข้อความที่ต้องถึงคน (ใคร, เรื่อง, ช่วงเวลาที่ยอมรับ) นอกเหนือจากนี้ถือว่าเกิน ยกเว้นข้อความย้ำ"""
import json, pathlib, sys
here = pathlib.Path(__file__).parent
S = json.loads((here / "scenarios.json").read_text())
R, T, BEDS = S["rule"], S["timing"], S["openBeds"]
m = lambda t: int(t[:2]) * 60 + int(t[3:])
hm = lambda x: f"{x//60:02d}:{x%60:02d}"

def day(d):
    a, b = m(d["from"]), m(d["to"])
    F = [(f["kind"], m(f["from"]), m(f["to"])) for f in d.get("faults", [])]
    on = lambda kind, t: any(k == kind and x <= t < y for k, x, y in F)
    def end_of(kind, t): return max(y for k, x, y in F if k == kind and x <= t < y)
    beds = [(m(t), n) for t, n in d["beds"]]
    used = lambda t: [n for s, n in beds if s <= t][-1]
    dark = lambda t: on("hiwin_down", t) or on("replica_stopped", t) or on("insight_blank_start", t)   # ไม่รู้ความจริง
    out = []
    def need(who, what, lo, hi, why):
        # Notify ไม่ทำงานในช่วงนั้น: ส่งได้หลังกลับมาเท่านั้น / เครื่องช่วยส่งดับ: ส่งได้หลังกลับมา
        if on("notify_down", hi):
            back = end_of("notify_down", hi)
            if back >= b: return
            hi = back + T["restartSlackMin"]
        if on("relay_down", lo) or on("relay_down", hi):
            back = end_of("relay_down", lo if on("relay_down", lo) else hi); hi = max(hi, back + T["relayBackMin"])
        if lo < b: out.append(dict(who=who, what=what, earliest=hm(lo), latest=hm(hi), why=why))

    # 1) เตียง: >=90% ต่อเนื่อง 10 นาที = เรื่องใหม่, <=85% ต่อเนื่อง 10 นาที = จบเรื่อง; ช่วงมองไม่เห็นเกิน 15 นาทีเริ่มจับเวลาใหม่
    is_open, since, last_seen, episodes = False, None, a, []
    for t in range(a, b):
        if dark(t) or on("notify_down", t): continue
        if t - last_seen > T["holeMin"]: since = None
        last_seen = t
        pct = used(t) * 100 / BEDS
        hit = pct <= R["clearPct"] if is_open else pct >= R["openPct"]
        if not hit: since = None; continue
        since = t if since is None else since
        if t - since >= (R["clearMin"] if is_open else R["openMin"]):
            if is_open: need("IPD", "RECOVERY", t, t + T["slackMin"], f"เหลือ {used(t)}/{BEDS} ตั้งแต่ {hm(since)}"); episodes[-1][1] = t
            else: need("IPD", "OPENED", t, t + T["slackMin"], f"เตียง {used(t)}/{BEDS} ({pct:.1f}%) ตั้งแต่ {hm(since)}"); episodes.append([t, b])
            is_open, since = not is_open, None
    # 2) ต้นทางใช้ไม่ได้: IT รู้ครั้งเดียวต่อเหตุ และรู้เมื่อกลับมา การเริ่มโปรแกรมใหม่ไม่ใช่การหาย
    for k, x, y in F:
        if k in ("hiwin_down", "replica_stopped"):
            need("IT", "OPENED", x, x + T["sourceAlertMin"], "ข้อมูลจาก HiWin ใช้ไม่ได้")
            if y < b: need("IT", "RECOVERY", y, y + T["sourceClearMin"], "ข้อมูลจาก HiWin กลับมา")
    # 3) สรุปเช้า 1 ครั้ง มีตัวเลข ถ้าข้อมูลกลับมาทัน 08:30 ให้รอ
    t = m(T["briefAt"])
    if a <= t < b:
        ready = t
        while (dark(ready) or on("notify_down", ready)) and ready < m(T["briefCatchUpUntil"]): ready += 1
        latest = m(T["briefLatest"]) if ready < m(T["briefLatest"]) else ready + T["restartSlackMin"]
        need("BRIEF", "OPENED", t, latest, "สรุปเช้าต้องมีตัวเลข")
    # 4) Notify เงียบเกิน 15 นาที: ต้องมีคนรู้
    for k, x, y in F:
        if k == "notify_down" and min(y, b) - x > T["silentAlertMin"]: need_raw(out, "IT", "SILENT", x, x + T["silentAlertMin"], "Notify หยุดทำงาน")
    out.sort(key=lambda e: (e["earliest"], e["who"]))
    remind = sum(max(0, (z - o - 1) // R["remindMin"]) for o, z in episodes)
    trial = d.get("trial", False)
    return dict(id=d["id"], name=d["name"], trial=trial, line=[] if trial else out, diary=out if trial else [],
                line_count=0 if trial else len(out), reminders_if_every_15=remind, episodes=[[hm(o), hm(z)] for o, z in episodes])

def need_raw(out, who, what, lo, hi, why): out.append(dict(who=who, what=what, earliest=hm(lo), latest=hm(hi), why=why))

key = [day(d) for d in S["days"]]
(here / "answer-key.json").write_text(json.dumps(key, ensure_ascii=False, indent=1))
for k in key:
    print(k["id"], k["name"], "| ต้องถึง LINE", k["line_count"], "| ย้ำตามกฎ 15 นาที", k["reminders_if_every_15"])
    for e in k["line"] or k["diary"]: print("    ", e["who"], e["what"], e["earliest"] + "-" + e["latest"], e["why"])
