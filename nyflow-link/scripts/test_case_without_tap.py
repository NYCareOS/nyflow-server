"""Lost card, card switch and patients without a card. Run ONLY against a throwaway instance with synthetic data.

usage: python3 scripts/test_case_without_tap.py http://127.0.0.1:18787 <db-container>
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
WS = "WS-CASE-TEST"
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


def case(enc):
    return req("/api/triage/case?id=" + enc)[1]


def key():
    return uuid.uuid4().hex


def retriage(enc, esi, ctx=None, **kw):
    ctx = ctx or case(enc)
    return req("/api/triage/record-case", {"workstation_id": WS, "encounter_id": enc, "esi": esi, "confirmed": True, "idempotency_key": key(),
                                           "expected_acuity": ctx["encounter"]["current_acuity"], **kw})[1]


def switch(enc, uid, reason="lost", ctx=None, **kw):
    ctx = ctx or case(enc)
    return req("/api/triage/switch-card", {"workstation_id": WS, "encounter_id": enc, "card_uid": uid, "expected_card_id": ctx.get("card_id"),
                                           "reason": reason, "confirmed": True, "idempotency_key": key(), **kw})[1]


def depart(enc, ctx=None, **kw):
    ctx = ctx or case(enc)
    return req("/api/triage/depart-case", {"workstation_id": WS, "encounter_id": enc, "disposition": "discharge", "expected_card_id": ctx.get("card_id"),
                                           "idempotency_key": key(), **kw})[1]


def undo(enc):
    return req("/api/triage/undo-depart-case", {"workstation_id": WS, "encounter_id": enc, "idempotency_key": key()})[1]


def open_ids():
    return {c["encounter_id"]: c for c in req("/api/triage/open-cases")[1]["cases"]}


def new_case(esi=3):
    uid = new_card()
    return uid, record(uid, esi, tap(uid))["encounter_id"]


def visit(enc):
    return sql(f"select arrived_at,current_acuity,(select string_agg(esi::text,',' order by seq) from app.triage_record t where t.encounter_id=e.id) from app.encounter e where id='{enc}'")


def assigned(enc):
    return sql(f"select string_agg(c.uid,',') from app.nfc_assignment a join app.nfc_card c on c.id=a.card_id where a.encounter_id='{enc}' and upper_inf(a.period)")


def active(uid):
    return sql(f"select active from app.nfc_card where uid='{uid}'")


# 1 บัตรหาย: เคสเดิม เวลามาถึงเดิม ประวัติ ESI เดิม บัตรใหม่
old, enc = new_case(3)
before = visit(enc)
check("case listed with its card", open_ids()[enc]["card_label"] == "TEST-" + old)
new = new_card()
check("switch needs confirmation", switch(enc, new, confirmed=False)["outcome"] == "CONFIRM_REQUIRED" and assigned(enc) == old)
check("reason required", switch(enc, new, reason=None)["outcome"] == "BAD_REQUEST")
ctx, k = case(enc), key()
r = switch(enc, new, ctx=ctx, idempotency_key=k)
check("lost card replaced", r["outcome"] == "CARD_SWITCHED" and r["old_card_disabled"] and assigned(enc) == new, r)
check("arrival, ESI and history unchanged", visit(enc) == before, visit(enc))
check("lost card disabled and refused on tap", active(old) == "f" and tap(old)["outcome"] == "INACTIVE_CARD")
check("new card opens the same case", tap(new)["encounter"]["id"] == enc)
again = switch(enc, new, ctx=ctx, idempotency_key=k)
check("retry replays, one audit row", again.get("replayed") and sql(f"select count(*) from app.encounter_event where encounter_id='{enc}' and event_type='card_replaced'") == "1", again)
check("same key with another card refused", switch(enc, new_card(), ctx=ctx, idempotency_key=k)["outcome"] == "DUPLICATE_REQUEST")
check("old screen refused", switch(enc, new_card(), ctx=ctx)["outcome"] == "STALE")
check("same card refused", switch(enc, new)["outcome"] == "SAME_CARD")
other, enc_other = new_case(2)
check("card of another patient refused", switch(enc, other)["outcome"] == "CARD_IN_USE" and assigned(enc_other) == other)
check("unknown and disabled cards refused", switch(enc, "DEADBEEF")["outcome"] == "UNKNOWN_CARD" and switch(enc, old)["outcome"] == "INACTIVE_CARD")
check("tap re-triage still works on the new card", record(new, 2, tap(new), confirmed=True)["outcome"] == "RETRIAGED")
third = new_card()
check("swap keeps the old card usable", switch(enc, third, "swap")["ok"] and active(new) == "t" and tap(new)["encounter"] is None)

# 2 บัตรถูกปิดใช้งานขณะผู้ป่วยยังอยู่ ER (เดิมติดทางตัน)
dead, enc2 = new_case(3)
sql(f"update app.nfc_card set active=false where uid='{dead}'")
check("disabled card flagged in list", open_ids()[enc2]["card_active"] is False)
check("re-triage without tapping", retriage(enc2, 2)["outcome"] == "RETRIAGED" and visit(enc2).endswith("|ESI-2|3,2"), visit(enc2))
check("switch away from disabled card", switch(enc2, new_card(), "damaged")["ok"])

# 3 ไม่มีบัตรเลย: ประเมินซ้ำต้องเป็นรายเดิม
n = no_card(1)["encounter_id"]
total = sql("select count(*) from app.encounter")
check("no-card case first in list", next(iter(open_ids().values()))["card_label"] is None and n in open_ids())
c = case(n)
check("re-triage needs confirmation", retriage(n, 2, confirmed=False)["outcome"] == "CONFIRM_REQUIRED")
k = key()
r = retriage(n, 2, c, idempotency_key=k)
check("no-card re-triage", r["outcome"] == "RETRIAGED" and r["encounter_id"] == n and r["previous_acuity"] == "ESI-1", r)
check("retry replays", retriage(n, 2, c, idempotency_key=k)["triage_id"] == r["triage_id"])
check("still one patient, two assessments", sql("select count(*) from app.encounter") == total and visit(n).endswith("|1,2"), visit(n))
check("old screen refused", retriage(n, 3, c)["outcome"] == "STALE")
check("time before last triage refused", retriage(n, 3, triaged_at=ago(hours=1))["outcome"] == "INVALID_TIME")
check("switch without a card refused", switch(n, new_card())["outcome"] == "NO_CARD")
lk = new_card()
check("link a card after re-triage", link(n, lk, tap(lk))["outcome"] == "CARD_LINKED" and tap(lk)["encounter"]["current_acuity"] == "ESI-2")

# 4 จำหน่ายโดยไม่แตะบัตร
n2 = no_card(4)["encounter_id"]
d = depart(n2)
check("depart without card", d["outcome"] == "DEPARTED" and d["card_result"] == "none" and n2 not in open_ids(), d)
check("closed case refuses more work", case(n2)["outcome"] == "CLOSED_VISIT" and depart(n2, {"card_id": None})["outcome"] == "CLOSED_VISIT")
check("undo returns it to waiting for a card", undo(n2)["ok"] and open_ids()[n2]["card_label"] is None)
check("undo twice refused", undo(n2)["outcome"] == "NOT_CLOSED")
c1, e1 = new_case()
check("card result is asked", depart(e1)["outcome"] == "CARD_RESULT_REQUIRED" and e1 in open_ids())
ctx, k = case(e1), key()
d = depart(e1, ctx, card_result="returned", idempotency_key=k)
check("returned card is free", d["ok"] and d["card_uid"] == c1 and active(c1) == "t" and tap(c1)["encounter"] is None, d)
check("depart retry replays", depart(e1, ctx, card_result="returned", idempotency_key=k).get("replayed"))
u = req("/api/triage/undo-depart", {"workstation_id": WS, "encounter_id": e1, "card_uid": c1, "idempotency_key": key()})[1]
check("undo with returned card", u["ok"] and assigned(e1) == c1, u)
c2, e2 = new_case()
d = depart(e2, card_result="lost")
check("lost card disabled at departure", d["ok"] and active(c2) == "f" and d["card_uid"] is None, d)
check("undo after lost card: case back, card stays disabled", undo(e2)["ok"] and open_ids()[e2]["card_label"] is None and active(c2) == "f")
f = new_card()
check("then link another card", link(e2, f, tap(f))["outcome"] in ("CARD_LINKED", "RECORDED") and assigned(e2) == f)
c3, e3 = new_case()
sql(f"update app.nfc_card set active=false where uid='{c3}'")
d = depart(e3, card_result="lost")
check("depart when the card was already disabled", d["ok"], d)
n4 = no_card(3)["encounter_id"]
sql(f"update app.encounter set arrived_at=now()-interval '3 hours' where id='{n4}'")
check("unknown delay reason refused", depart(n4, delay_reason="nope")["outcome"] == "BAD_REQUEST")
check("over 2 h asks for the delay reason", depart(n4)["outcome"] == "DELAY_REASON_REQUIRED" and depart(n4, delay_reason="wait_lab_xray")["ok"])
sql(f"update app.encounter set departed_at=now()-interval '16 minutes' where id='{n4}'")
check("undo after 15 min refused", undo(n4)["outcome"] == "UNDO_EXPIRED")
# อยู่เกิน 2 ชั่วโมง: "อื่นๆ" ต้องมีรายละเอียด และ "ลืมกดจำหน่าย" เป็นเหตุผลของตัวเอง
for kind, make, kw in (("no card", lambda: no_card(3)["encounter_id"], {}), ("card", lambda: new_case()[1], {"card_result": "returned"})):
    a, b = make(), make()
    sql(f"update app.encounter set arrived_at=now()-interval '3 hours' where id in ('{a}','{b}')")
    for note in (None, "", " . ", "-", "ก"):
        r = depart(a, delay_reason="other", note=note, **kw)
        check(f"{kind}: other with note {note!r} refused, case stays open", r["outcome"] == "DELAY_NOTE_REQUIRED" and r["er_los_minutes"] >= 180 and a in open_ids(), r)
    for note in ("HN 000012345", "โทร ๐๘๑๒๓๔๕"):
        r = depart(a, delay_reason="wait_bed", note=note, **kw)
        check(f"{kind}: long number in the note refused and not stored", r["outcome"] == "DELAY_NOTE_NUMBER" and a in open_ids()
              and sql(f"select count(*) from app.encounter_event where encounter_id='{a}' and note like '%{note}%'") == "0", r)
    ctx, k = case(a), key()
    r = depart(a, ctx, delay_reason="other", note="รอล่าม 2 รอบ", idempotency_key=k, **kw)
    check(f"{kind}: other with a detail is saved", r["ok"] and sql(f"select delay_reason||'|'||delay_note from app.encounter where id='{a}'") == "other|รอล่าม 2 รอบ"
          and sql(f"select count(*) from app.encounter_event where encounter_id='{a}' and note like '%รอล่าม 2 รอบ%'") == "1", r)
    check(f"{kind}: retry replays", depart(a, ctx, delay_reason="other", note="รอล่าม 2 รอบ", idempotency_key=k, **kw).get("replayed"))
    c = make()
    sql(f"update app.encounter set arrived_at=now()-interval '3 hours' where id='{c}'")
    r = depart(c, delay_reason="wait_refer_accept", **kw)
    check(f"{kind}: waiting for a doctor to accept the refer is its own reason", r["ok"] and sql(f"select delay_reason from app.encounter where id='{c}'") == "wait_refer_accept", r)
    r = depart(b, delay_reason="forgot_depart", **kw)
    check(f"{kind}: forgot to press needs no detail", r["ok"] and r["delay_reason"] == "forgot_depart", r)

# 5 พร้อมกัน
_, e5 = new_case()
ctx, cards = case(e5), [new_card() for _ in range(6)]
with ThreadPoolExecutor(6) as ex:
    out = [r["outcome"] for r in ex.map(lambda u: switch(e5, u, ctx=ctx), cards)]
check("6 switches of one case: one wins", sorted(out) == ["CARD_SWITCHED"] + ["STALE"] * 5, out)
cases, free = [new_case()[1] for _ in range(6)], new_card()
with ThreadPoolExecutor(6) as ex:
    out = [r["outcome"] for r in ex.map(lambda e: switch(e, free), cases)]
check("6 cases want one card: one wins", sorted(out) == ["CARD_IN_USE"] * 5 + ["CARD_SWITCHED"], out)
for i in range(8):
    u, e = new_case()
    ctx, tc, n1 = case(e), tap(u), new_card()
    with ThreadPoolExecutor(3) as ex:
        jobs = [ex.submit(switch, e, n1, "lost", ctx), ex.submit(record, u, 2, tc, confirmed=True), ex.submit(depart, e, ctx, card_result="returned")]
        out = [j.result()["outcome"] for j in jobs]
    if "ERROR" in out or sql(f"select count(*) from app.nfc_assignment where encounter_id='{e}' and upper_inf(period)") not in ("0", "1"):
        check("switch, tap and depart at once", False, out)
check("switch, tap and depart at once: no deadlock", True)

# 6 ข้อมูลผิดและข้อมูลส่วนบุคคล
check("bad case id", req("/api/triage/case?id=x")[0] == 400 and case(str(uuid.uuid4()))["outcome"] == "NOT_FOUND")
check("bad ESI", req("/api/triage/record-case", {"workstation_id": WS, "encounter_id": n, "esi": 9, "confirmed": True, "idempotency_key": "x"})[0] == 400)
vn = "VN9" + str(uuid.uuid4().int)[:8]
sql(f"insert into app.his_visit(vn,hn,service_point,visit_type,registered_at) values ('{vn}','000099999','ER','ER',now())")
s, sess = req("/api/demo/tap", {"workstation_id": "WS-CASE-REG", "card_uid": lk})
bd = req("/api/bind", {"session_id": sess["session_id"], "workstation_id": "WS-CASE-REG", "hn": "000099999", "vn": vn, "identity_verified": True, "idempotency_key": key()})[1]
check("registration binds HN to the linked card", bd["outcome"] == "BOUND", bd)
check("switch keeps HN and VN", switch(n, new_card())["ok"] and (case(n)["hn"], case(n)["vn"]) == ("000099999", vn), case(n))
check("list has no name, HN or VN", not any(w in json.dumps(req("/api/triage/open-cases")[1]) for w in ('"hn"', '"vn"', "his_visit", "patient_id", "display_name", "000099999")))
check("no patient has two open cards", sql("select count(*) from (select encounter_id from app.nfc_assignment where upper_inf(period) group by 1 having count(*)>1) x") == "0")
print(f"CASE_TEST_PASSED {passed}")
