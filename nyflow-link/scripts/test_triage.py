"""Triage (ESI) test. Run ONLY against a throwaway instance with synthetic data.

usage: python3 scripts/test_triage.py http://127.0.0.1:18787 <db-container>
"""
import datetime as dt
import json
import queue
import subprocess
import sys
import threading
import urllib.error
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor

BASE, DB = sys.argv[1].rstrip("/"), sys.argv[2]
WS = "WS-ER-TEST"
passed = 0


def check(name, cond, info=""):
    global passed
    if not cond:
        raise SystemExit(f"FAIL {name}: {info}")
    passed += 1
    print("PASS", name)


def req(path, payload=None, headers=None):
    r = urllib.request.Request(BASE + path, data=None if payload is None else json.dumps(payload).encode(),
                               headers={"Content-Type": "application/json", **(headers or {})})
    try:
        with urllib.request.urlopen(r, timeout=10) as resp:
            return resp.status, json.loads(resp.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read())


def sql(q):
    p = subprocess.run(["docker", "exec", DB, "sh", "-c", 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qAt -v ON_ERROR_STOP=1 -c "$1"', "_", q],
                       capture_output=True, text=True)
    return (p.stdout + p.stderr).strip()


def new_card():
    uid = uuid.uuid4().hex[:8].upper()
    sql(f"insert into app.nfc_card(uid,label) values ('{uid}','TEST-{uid}')")
    return uid


def tap(uid, ws=WS):
    return req("/api/demo/tap", {"workstation_id": ws, "card_uid": uid, "view": "triage"})[1]


def record(uid, esi, ctx, key=None, **kw):
    e = ctx.get("encounter") or {}
    return req("/api/triage/record", {"workstation_id": WS, "card_uid": uid, "esi": esi, "expected_encounter_id": e.get("id"),
                                      "expected_acuity": e.get("current_acuity"), "idempotency_key": key or uuid.uuid4().hex, **kw})[1]


def no_card(esi, **kw):
    return req("/api/triage/record-no-card", {"workstation_id": WS, "esi": esi, "idempotency_key": uuid.uuid4().hex, **kw})[1]


def link(enc, uid, ctx, **kw):
    return req("/api/triage/link-card", {"workstation_id": WS, "encounter_id": enc, "card_uid": uid, "idempotency_key": uuid.uuid4().hex,
                                         "expected_encounter_id": (ctx.get("encounter") or {}).get("id"), **kw})[1]


def ago(**kw):
    return (dt.datetime.now(dt.timezone.utc) - dt.timedelta(**kw)).isoformat()


def when(s):
    return dt.datetime.fromisoformat(s)


class Sse:
    def __init__(self, ws, view=""):
        self.q, ready = queue.Queue(), threading.Event()

        def run():
            with urllib.request.urlopen(f"{BASE}/api/events?ws={ws}{view}", timeout=40) as r:
                ready.set()
                name = None
                for line in r:
                    if line.startswith(b"event: "):
                        name = line[7:].strip().decode()
                    elif line.startswith(b"data: "):
                        self.q.put((name, json.loads(line[6:])))
        threading.Thread(target=run, daemon=True).start()
        ready.wait(5)

    def wait(self, name, timeout=3):
        try:
            while True:
                n, d = self.q.get(timeout=timeout)
                if n == name:
                    return d
        except queue.Empty:
            return None


# 1 แตะบัตรว่าง + ESI
a = new_card()
c = tap(a)
check("free card has no encounter", c["ok"] and c["encounter"] is None, c)
sessions = sql("select count(*) from app.registration_binding_session")
key = uuid.uuid4().hex
r = record(a, 3, c, key)
check("card then ESI 3", r["ok"] and r["outcome"] == "RECORDED" and r["esi"] == 3 and r["time_quality"] == "observed", r)
enc = r["encounter_id"]
check("new visit is temporary, arrival marked estimated, no HN/VN needed",
      sql(f"select registration_status,arrived_time_quality,his_visit_number is null,current_acuity from app.encounter where id='{enc}'") == "temporary|estimated|t|ESI-3")
check("triage does not open a registration session", sql("select count(*) from app.registration_binding_session") == sessions)
again = record(a, 3, c, key)
check("same key replays, no duplicate", again["triage_id"] == r["triage_id"] and again["replayed"] and sql(f"select count(*) from app.triage_record where encounter_id='{enc}'") == "1")
check("same key with other ESI refused", record(a, 1, c, key)["outcome"] == "DUPLICATE_REQUEST")

# 2 คัดกรองซ้ำ
arrived = sql(f"select arrived_at from app.encounter where id='{enc}'")
check("stale screen refused", record(a, 2, c)["outcome"] == "STALE")
c2 = tap(a)
check("tap shows old ESI", c2["encounter"]["current_acuity"] == "ESI-3" and len(c2["encounter"]["history"]) == 1)
x = record(a, 2, c2)
check("re-triage needs confirmation", x["outcome"] == "CONFIRM_REQUIRED" and x["confirm"] == ["retriage"], x)
r2 = record(a, 2, c2, confirmed=True, reason="อาการแย่ลง <b>")
check("re-triage saved", r2["outcome"] == "RETRIAGED" and r2["previous_acuity"] == "ESI-3", r2)
check("history keeps both rows", sql(f"select string_agg(coalesce(previous_acuity,'-')||'>'||esi,',' order by seq) from app.triage_record where encounter_id='{enc}'") == "->3,ESI-3>2")
check("arrival time unchanged", sql(f"select arrived_at from app.encounter where id='{enc}'") == arrived)
check("audit has actor, old, new, reason", sql(f"select actor_id,old_value,new_value,note like '%reason=อาการแย่ลง%' from app.encounter_event where encounter_id='{enc}' and event_type='triage_changed'")
      == "00000000-0000-4000-8000-000000000002|ESI-3|ESI-2|t")
for q in ("update app.triage_record set esi=1", "delete from app.triage_record", "truncate app.triage_record cascade"):
    check("append-only: " + q.split()[0], "append-only" in sql(q))

# 3 ESI 1 ไม่รอบัตร + เชื่อมบัตรว่างภายหลัง
n = no_card(1, bed_label="เตียงกู้ชีพ 1")
check("ESI 1 without card", n["outcome"] == "RECORDED_NO_CARD" and n["encounter"]["temp_code"].startswith("T-"), n)
lst = req("/api/triage/recent")[1]
check("waiting list shows it", any(i["encounter_id"] == n["encounter_id"] for i in lst["waiting_card"]))
b = new_card()
l = link(n["encounter_id"], b, tap(b))
check("late link keeps triage time", l["outcome"] == "CARD_LINKED" and when(l["triaged_at"]) == when(n["triaged_at"]), l)
check("link is audited as late", sql(f"select count(*) from app.encounter_event where encounter_id='{n['encounter_id']}' and event_type='card_linked_late'") == "1")
check("cannot link twice", link(n["encounter_id"], b, tap(b))["outcome"] == "ALREADY_LINKED")
check("leaves waiting list", all(i["encounter_id"] != n["encounter_id"] for i in req("/api/triage/recent")[1]["waiting_card"]))

# 4 เชื่อมกับบัตรที่จุดแรกรับเปิดไว้แล้ว
d = new_card()
sql(f"select app.registration_open_temporary_visit('{d}','er',now()-interval '20 minutes')")
n2 = no_card(1)
cd = tap(d)
check("merge needs confirmation", link(n2["encounter_id"], d, cd)["confirm"] == ["merge"])
m = link(n2["encounter_id"], d, cd, confirmed=True)
check("merge keeps time, marks backfilled", m["outcome"] == "CARD_MERGED" and when(m["triaged_at"]) == when(n2["triaged_at"]) and m["time_quality"] == "backfilled", m)
check("merge keeps card visit arrival", m["encounter_id"] == cd["encounter"]["id"] and when(m["encounter"]["arrived_at"]) == when(cd["encounter"]["arrived_at"]))
check("temporary case closed, its history kept", sql(f"select status,(select count(*) from app.triage_record t where t.encounter_id=e.id) from app.encounter e where id='{n2['encounter_id']}'") == "closed|1")
n3 = no_card(2)
check("card of a triaged patient refused", link(n3["encounter_id"], a, tap(a), confirmed=True)["outcome"] == "CARD_IN_USE")

# 5 เวลาย้อนหลัง
e5 = new_card()
t = ago(minutes=30)
r5 = record(e5, 4, tap(e5), triaged_at=t)
check("backfilled time marked estimated", r5["ok"] and r5["time_quality"] == "estimated" and when(r5["triaged_at"]) == when(t), r5)
check("time before last triage refused", record(e5, 3, tap(e5), confirmed=True, triaged_at=ago(hours=1))["outcome"] == "INVALID_TIME")
check("future time refused", no_card(1, triaged_at=ago(hours=-1))["outcome"] == "INVALID_TIME")
check("time older than 24 h refused", no_card(1, triaged_at=ago(hours=25))["outcome"] == "INVALID_TIME")

# 6 บัตรผิดปกติ / ข้อมูลผิด
check("unknown card", tap("DEADBEEF")["outcome"] == "UNKNOWN_CARD" and record("DEADBEEF", 2, {})["outcome"] == "UNKNOWN_CARD")
f = new_card()
sql(f"update app.nfc_card set active=false where uid='{f}'")
check("inactive card", tap(f)["outcome"] == "INACTIVE_CARD")
g = new_card()
sql(f"select app.registration_open_temporary_visit('{g}','er',now()-interval '20 hours')")
check("visit left open > 12 h needs confirmation", record(g, 3, tap(g))["confirm"] == ["old_visit"])
h = new_card()
sql(f"select app.registration_open_temporary_visit('{h}','opd',now())")
check("OPD visit needs confirmation", record(h, 3, tap(h))["confirm"] == ["other_location"])
for bad in (0, 6, "2", None, True, 2.5):
    check(f"bad ESI {bad!r}", req("/api/triage/record-no-card", {"workstation_id": WS, "esi": bad, "idempotency_key": "x"})[0] == 400)
check("missing key", req("/api/triage/record-no-card", {"workstation_id": WS, "esi": 1})[0] == 400)
check("time without timezone", req("/api/triage/record-no-card", {"workstation_id": WS, "esi": 1, "idempotency_key": "x", "triaged_at": "2026-12-20T10:00:00"})[0] == 400)

# 7 พร้อมกัน
p = new_card()
cp = tap(p)
with ThreadPoolExecutor(10) as ex:
    out = list(ex.map(lambda i: record(p, 1 + i % 5, cp)["outcome"], range(10)))
check("10 screens on one free card: one saved", sorted(out) == ["RECORDED"] + ["STALE"] * 9, out)
with ThreadPoolExecutor(10) as ex:
    out = list(ex.map(lambda i: req("/api/triage/record-no-card", {"workstation_id": WS, "esi": 1, "idempotency_key": "burst-" + p})[1]["encounter_id"], range(10)))
check("10 retries of one request: one visit", len(set(out)) == 1, out)

# 8 เส้นทางแตะบัตรจากเครื่องอ่านจริง (bridge)
token = {"X-Bridge-Token": subprocess.run(["docker", "exec", DB.replace("-db", "-app"), "printenv", "BRIDGE_TOKEN"], capture_output=True, text=True).stdout.strip()}
check("bridge needs token", req("/api/tap", {"workstation_id": WS, "card_uid": a})[0] == 401)
tri = Sse("WS-T1", "&view=triage")
q = new_card()
s, body = req("/api/tap", {"workstation_id": "WS-T1", "card_uid": q}, token)
ev = tri.wait("triage_tap")
check("reader tap reaches triage page", s == 200 and ev and ev["card_label"] == "TEST-" + q and ev["reader"] == "ACR122U", ev)
check("tap did not open registration session", sql("select count(*) from app.registration_binding_session where workstation_id='WS-T1'") == "0")
reg = Sse("WS-T2")
s, body = req("/api/tap", {"workstation_id": "WS-T2", "card_uid": a}, token)
check("registration-only station unchanged", s == 200 and body["state"] == "CARD_DETECTED" and reg.wait("card_tap")["encounter"]["current_acuity"] == "ESI-2")
check("no cross-station tap", tri.wait("triage_tap", 1) is None)
t3_sessions = sql("select count(*) from app.registration_binding_session where workstation_id='WS-T3'")
both_r, both_t = Sse("WS-T3"), Sse("WS-T3", "&view=triage")
req("/api/tap", {"workstation_id": "WS-T3", "card_uid": a}, token)
check("both pages open: only triage gets the tap", both_t.wait("triage_tap") and both_r.wait("card_tap", 1) is None)
check("and no registration session opens behind it", sql("select count(*) from app.registration_binding_session where workstation_id='WS-T3'") == t3_sessions)
req("/api/bridge/heartbeat", {"workstation_id": "WS-T3", "reader": "ACS ACR122U"}, token)
check("reader status reaches triage page", both_t.wait("bridge_status")["online"])
check("no name, HN or VN in triage list", not any(w in json.dumps(req("/api/triage/recent")[1]) for w in ("pending_hn", "his_visit", "patient_id", "display_name")))

# 9 คัดกรองก่อน แล้วห้องบัตรผูก VN: เวลาและ ESI ต้องอยู่เดิม
s, sess = req("/api/demo/tap", {"workstation_id": "WS-T4", "card_uid": b})
bd = req("/api/bind", {"session_id": sess["session_id"], "workstation_id": "WS-T4", "hn": "000099999", "vn": "VN691220004", "identity_verified": True, "idempotency_key": uuid.uuid4().hex})[1]
check("emergency case then registration binds VN", bd["outcome"] == "BOUND", bd)
check("ESI and triage time survive binding", sql(f"select current_acuity,registration_status,(select count(*) from app.triage_record t where t.encounter_id=e.id) from app.encounter e where id='{n['encounter_id']}'") == "ESI-1|bound|1")
print(f"TRIAGE_TEST_PASSED {passed}")
