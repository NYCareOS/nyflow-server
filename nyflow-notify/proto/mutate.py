#!/usr/bin/env python3
"""ถอดตัวป้องกันทีละตัวบนสำเนา แล้วดูว่าวันสมมติหรือชุดทดสอบเดิมล้มไหม: python3 proto/mutate.py"""
import json, pathlib, shutil, subprocess, sys, concurrent.futures as cf
sys.path.insert(0, str(pathlib.Path(__file__).parent)); import score
here = score.here; notify = here.parent; MUT = here / ".mut"
BASE = json.loads((here / "variants.json").read_text())["proposed"]
RE, SA, SC, OW, RL = "src/ruleEngine.ts", "src/sandboxAdapter.ts", "src/scheduler.ts", "src/outboxWorker.ts", "relay.mjs"
TO = ('return { kind: "unknown", errorCategory: "provider_409_unknown" };', 'return { kind: "retryable", errorCategory: "x" };')
MEM = ('if (prev && prev.status === "sent") return', 'if (false) return'), ('    if (prev) {\n      // pending', '    if (false) {\n      // pending')
P = lambda **k: {"policy": k}
CO, BT = "src/collectors.ts", "src/bedText.ts"
M = [ # ชื่อ, วันที่ใช้, การแก้, ค่าตั้ง
 ("ครบทุกตัว (ต้องผ่าน)", "S02,S04,S05,S07,S09,S10,S11,S12,S13,S15,S17,S18", [], {}),
 ("ข้อมูลหาย ≠ เตียงว่าง", "S05,S17", [(RE, 'args.snapshot.quality_status !== "VALID" || args.snapshot.value === null', 'false'), (RE, 'const value = args.snapshot.value;', 'const value = args.snapshot.value ?? 0;')], {}),
 ("รอเกินเกณฑ์ครบ 10 นาที", "S04,S18", [(RE, '>= rule.persistence_sec', '>= 0')], {}),
 ("ช่องว่างระหว่าง 90% กับ 85%", "S02", [(RE, 'const recThreshold = rule.recovery_threshold ?? threshold;', 'const recThreshold = threshold;')], {}),
 ("ไม่รู้ผล = Notify ไม่ส่งซ้ำ", "S09", [(SA, *TO)], {}),
 ("เครื่องช่วยส่งจำรายการที่ส่งแล้ว", "S09", [(RL, *MEM[0]), (RL, *MEM[1])], {}),
 ("สองชั้นข้างบนพร้อมกัน", "S09", [(SA, *TO), (RL, *MEM[0]), (RL, *MEM[1])], {}),
 ("สรุปเช้าวันละครั้ง", "S01", [(RE, 'if (await args.store.hasEvent(dedupKey))', 'if (false)')], {}),
 ("สรุปเช้าชดเชยหลังระบบล่ม", "S07", [], P(briefUntilMin=15)),
 ("สรุปเช้ารอตัวเลขใหม่", "S15", [], P(briefWaitMin=0)),
 ("ข้อมูลเริ่มระบบไม่นับว่าหาย", "S12", [(CO, "value: unknown ? null : 999", "value: unknown ? 0 : 999"), (CO, 'quality_status: unknown ? "UNAVAILABLE" : "VALID"', 'quality_status: "VALID"')], {}),
 ("ลองส่งใหม่นานพอ", "S10", [], P(maxAttempts=5, maxBackoffSec=900)),
 ("แถวทดลองส่งออกไม่ได้", "S13", [(RE, 'state: args.incident.trial ? "SIMULATED" : "PENDING"', 'state: "PENDING"')], {}),
 ("สัญญาณชีพ", "S11", [], {"heartbeat": False}),
 ("ใช้เลขตรงตัดสิน", "S02,S04,S18", [], {"exactBeds": False}),
 ("ซ่อนเลขตรงจากหน้าสถานะ", "S02,S04", [(BT, "return { ...rest, value: s.value === null ? null : display_value };", "return rest;")], {}),
 ("ซ่อนเลขตรงจากข้อความ", "S02,S04,S16,S18", [(BT, "return s.display_value ?? s.value;", "return s.value;")], {}),
]
def build(i, subs, tests=False):
    d = MUT / f"m{i}"; shutil.copytree(notify / "src", d / "src"); shutil.copy(notify.parent / "nyflow-relay/relay.mjs", d / "relay.mjs")
    for f, a, b in subs:
        p = d / f; t = p.read_text(); assert t.count(a) == 1, (f, a, t.count(a)); p.write_text(t.replace(a, b))
    return d
def run(i_m):
    i, (name, days, subs, extra) = i_m; d = build(i, subs)
    cfg = {**BASE, **extra, "src": f".mut/{d.name}/src", "relay": f".mut/{d.name}/relay.mjs"}
    r = subprocess.run([sys.executable, str(here / "run.py"), f"mut{i}", json.dumps(cfg), days], capture_output=True, text=True, env={**__import__("os").environ, "JOBS": "2"})
    why = [r.stdout[-200:]] if r.returncode else []
    for s in score.table(f"mut{i}"):
        bad = {k: s["c"][k] for k in ("พลาด", "เกิน", "ช้า", "ซ้ำ") if s["c"][k]}
        if bad or s["broken"]: why.append(f"{s['day']} {bad or ''} {'; '.join(s['broken'])}".strip())
    return name, days, not why, why
def privacy():
    rows = []
    for i, (name, subs) in enumerate([("ด่านข้อมูลผู้ป่วยใน Notify", [("src/privacy.ts", None, None)])], 90):
        d = build(i, []); p = d / "src/privacy.ts"; t = p.read_text(); a = "export function validateOutboundPayload"
        assert t.count(a) == 1; p.write_text(t.replace(a, "export function validateOutboundPayload(_: unknown): { ok: true } { return { ok: true }; }\nfunction unusedOld"))
        shutil.copytree(notify / "test", d / "test"); (d / "db").symlink_to(notify / "db"); 
        r = subprocess.run("node --import tsx --test " + str((d / "test/foundation.test.ts").relative_to(notify)), shell=True, cwd=notify, capture_output=True, text=True)
        fails = [l.strip() for l in r.stdout.splitlines() if l.strip().startswith("not ok")]
        rows.append((name, "ชุดทดสอบเดิม", r.returncode == 0, fails[:2]))
    return rows
def beat():
    d = build(95, [(SC, "nowMs - this.lastGoodCollectMs > 180_000", "false")])
    out = []
    for arg in ("../src", f".mut/{d.name}/src"):
        r = json.loads(subprocess.run(["node", "--import", "tsx", "proto/watch-compare.ts", arg], cwd=notify, capture_output=True, text=True).stdout)
        out.append(next(x["A"] for x in r if x["fault"].startswith("ดึงข้อมูลค้าง")))
    assert out[0] is not None
    return [("สัญญาณชีพต้องมาจากรอบที่สำเร็จ", "ดึงข้อมูลค้าง", out[1] is not None, [f"เครื่องช่วยส่งแจ้งที่นาที {out[0]} -> {out[1]}"])]
shutil.rmtree(MUT, ignore_errors=True)
try:
    with cf.ThreadPoolExecutor(4) as ex: rows = list(ex.map(run, enumerate(M)))
    rows += privacy() + beat()
finally: shutil.rmtree(MUT, ignore_errors=True)
for n, d, ok, why in rows: print(("ผ่าน" if ok else "ล้ม "), "|", n, "|", d, "|", " / ".join(why))
(here / "out/mutate.json").write_text(json.dumps(rows, ensure_ascii=False))
