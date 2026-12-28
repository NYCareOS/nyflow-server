"""Safety guards of the ER triage flows, one named scenario per guard. Throwaway instance and synthetic data only.

usage: python3 scripts/test_safety_guards.py http://127.0.0.1:18787 <db-container> <app-container> [--mutate [report.json]]

Without --mutate every scenario must pass. With --mutate each guard is removed from a copy that runs in the
throwaway containers, its scenario must then FAIL, and the original is put back. Files in the repo never change.
"""
import datetime as dt
import json
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

BASE, DB, APP = sys.argv[1].rstrip("/"), sys.argv[2], sys.argv[3]
ROOT = Path(__file__).resolve().parents[1]
WS = "WS-GUARD-TEST"
SQL_FILES = [f for f in sorted((ROOT / "db/init").glob("*.sql")) if f.name[:2] >= "03"]


class Broken(Exception):
    pass


def ok(cond, info=""):
    if not cond:
        raise Broken(str(info)[:300])


def req(path, payload=None):
    r = urllib.request.Request(BASE + path, data=None if payload is None else json.dumps(payload).encode(),
                               headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(r, timeout=15) as resp:
            return json.loads(resp.read())
    except urllib.error.HTTPError as e:
        return json.loads(e.read())


def psql(text, check=True):
    p = subprocess.run(["docker", "exec", "-i", DB, "sh", "-c", 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qAt -v ON_ERROR_STOP=1'],
                       input=text, capture_output=True, text=True)
    if check and p.returncode:
        raise SystemExit("SQL failed: " + p.stderr[:600])
    return (p.stdout + p.stderr).strip()


def new_card():
    uid = uuid.uuid4().hex[:8].upper()
    psql(f"insert into app.nfc_card(uid,label) values ('{uid}','TEST-{uid}')")
    return uid


def key():
    return uuid.uuid4().hex


def post(path, **body):
    return req("/api/triage/" + path, {"workstation_id": WS, "idempotency_key": key(), **body})


def tap(uid):
    return req("/api/demo/tap", {"workstation_id": WS, "card_uid": uid, "view": "triage"})


def record(uid, esi, seen, **kw):
    e = seen.get("encounter") or {}
    return post("record", **{"card_uid": uid, "esi": esi, "expected_encounter_id": e.get("id"), "expected_acuity": e.get("current_acuity"), **kw})


def patient(esi=3):
    uid = new_card()
    r = record(uid, esi, tap(uid))
    ok(r.get("ok"), r)
    return uid, r["encounter_id"]


def no_card(esi=2, **kw):
    r = post("record-no-card", esi=esi, **kw)
    ok(r.get("ok"), r)
    return r["encounter_id"]


def case(enc):
    return req("/api/triage/case?id=" + enc)


def link(enc, uid, seen, **kw):
    return post("link-card", encounter_id=enc, card_uid=uid, expected_encounter_id=(seen.get("encounter") or {}).get("id"), **kw)


def switch(enc, uid, seen, reason="lost", **kw):
    return post("switch-card", **{"encounter_id": enc, "card_uid": uid, "expected_card_id": seen["card_id"], "reason": reason, "confirmed": True, **kw})


def esis(enc):
    return psql(f"select string_agg(esi::text, ',' order by seq) from app.triage_record where encounter_id='{enc}'")


def cards_of(enc):
    return psql(f"select string_agg(c.uid, ',') from app.nfc_assignment a join app.nfc_card c on c.id=a.card_id where a.encounter_id='{enc}' and upper_inf(a.period)")


def ago(**kw):
    return (dt.datetime.now(dt.timezone.utc) - dt.timedelta(**kw)).isoformat()


def age(enc, hours):
    psql(f"update app.encounter set arrived_at = arrived_at - interval '{hours} hours' where id='{enc}'")


# ---------------------------------------------------------------- scenarios
def stale_card():
    """จอที่ 1 ค้างค่าเก่า ผู้ป่วยอีกรายได้บัตรใบนั้นไปแล้ว: ESI ต้องไม่ลงผิดคน"""
    uid = new_card()
    old = tap(uid)
    enc = record(uid, 4, old)["encounter_id"]
    r = record(uid, 1, old, confirmed=True)
    ok(r["outcome"] == "STALE" and esis(enc) == "4", (r["outcome"], esis(enc)))


def confirm_retriage():
    """แตะบัตรที่มีผู้ป่วยอยู่แล้วแล้วเลือก ESI: ต้องถามก่อนว่าเป็นรายเดียวกัน"""
    uid, enc = patient(3)
    r = record(uid, 5, tap(uid))
    ok(r["outcome"] == "CONFIRM_REQUIRED" and esis(enc) == "3", (r["outcome"], esis(enc)))


def confirm_old_visit():
    """บัตรค้างจากผู้ป่วยรายก่อนเกิน 12 ชั่วโมงที่ยังไม่มี ESI: ต้องถามก่อน"""
    uid = new_card()
    enc = json.loads(psql(f"select app.registration_open_temporary_visit('{uid}','er')"))["encounter_id"]
    age(enc, 13)
    r = record(uid, 3, tap(uid))
    ok(r["outcome"] == "CONFIRM_REQUIRED" and not esis(enc), r["outcome"])


def confirm_other_location():
    """บัตรที่รายการอยู่จุดอื่น (OPD): ต้องถามก่อน"""
    uid = new_card()
    psql(f"select app.registration_open_temporary_visit('{uid}','opd')")
    r = record(uid, 3, tap(uid))
    ok(r["outcome"] == "CONFIRM_REQUIRED", r["outcome"])


def retry_once():
    """คำตอบหายแล้วส่งซ้ำด้วยรหัสเดิม: ได้คำตอบเดิม ไม่เพิ่มผู้ป่วยหรือประวัติ"""
    n = psql("select count(*) from app.encounter")
    k = key()
    a, b = post("record-no-card", esi=2, idempotency_key=k), post("record-no-card", esi=2, idempotency_key=k)
    ok(a["ok"] and b.get("ok") and b.get("triage_id") == a["triage_id"], b)
    ok(int(psql("select count(*) from app.encounter")) == int(n) + 1, "duplicate patient")


def key_reuse():
    """รหัสเดิมแต่เนื้อหาต่างกัน: ห้ามตอบว่าสำเร็จ"""
    k = key()
    post("record-no-card", esi=2, idempotency_key=k)
    r = post("record-no-card", esi=5, idempotency_key=k)
    ok(r["outcome"] == "DUPLICATE_REQUEST", r)


def race_first_tap():
    """8 จอแตะบัตรว่างใบเดียวกันพร้อมกัน: ได้ผู้ป่วยรายเดียว ผลเดียว และจอที่แพ้ได้คำตอบที่บอกให้ตรวจใหม่"""
    for _ in range(3):
        uid = new_card()
        seen = tap(uid)
        with ThreadPoolExecutor(8) as ex:
            out = sorted(r["outcome"] for r in ex.map(lambda i: record(uid, 1 + i % 5, seen), range(8)))
        ok(out == ["RECORDED"] + ["STALE"] * 7, out)


def race_retriage():
    """8 จอประเมินซ้ำรายเดียวกันพร้อมกัน: ชนะจอเดียว ไม่เขียนทับกันเงียบ ๆ"""
    for _ in range(3):
        uid, enc = patient(3)
        seen = tap(uid)
        with ThreadPoolExecutor(8) as ex:
            out = sorted(r["outcome"] for r in ex.map(lambda i: record(uid, 1 + i % 2, seen, confirmed=True), range(8)))
        ok(out == ["RETRIAGED"] + ["STALE"] * 7, out)


def append_only():
    """แก้หรือลบประวัติคัดกรองไม่ได้"""
    _, enc = patient(3)
    psql(f"update app.triage_record set esi=1 where encounter_id='{enc}'", check=False)
    psql(f"delete from app.triage_record where encounter_id='{enc}'", check=False)
    ok(esis(enc) == "3", esis(enc))


def time_rules():
    """เวลาคัดกรองย้อนหลังต้องไม่อยู่ในอนาคต ไม่เกิน 24 ชั่วโมง และไม่ก่อนครั้งล่าสุด"""
    uid, _ = patient(3)
    for at in (ago(hours=-2), ago(hours=30), ago(hours=1)):
        r = record(uid, 2, tap(uid), confirmed=True, triaged_at=at)
        ok(r["outcome"] == "INVALID_TIME", (at, r["outcome"]))


def arrival_kept():
    """ประเมินซ้ำแล้วเวลามาถึงเดิมไม่เปลี่ยน"""
    uid, enc = patient(3)
    age(enc, 1)
    before = psql(f"select arrived_at from app.encounter where id='{enc}'")
    ok(record(uid, 2, tap(uid), confirmed=True)["ok"])
    ok(psql(f"select arrived_at from app.encounter where id='{enc}'") == before, "arrival moved")


def history_kept():
    """ประเมินซ้ำเพิ่มประวัติ ไม่ทับค่าเดิม และค่าปัจจุบันตรงกับครั้งล่าสุด"""
    uid, enc = patient(3)
    r = record(uid, 2, tap(uid), confirmed=True)
    ok(r["ok"] and r["previous_acuity"] == "ESI-3" and esis(enc) == "3,2", esis(enc))
    ok(case(enc)["encounter"]["current_acuity"] == "ESI-2")


def disabled_card():
    """บัตรที่แจ้งหายแล้วมีคนเก็บมาแตะ: ใช้ไม่ได้"""
    uid = new_card()
    psql(f"update app.nfc_card set active=false where uid='{uid}'")
    r = record(uid, 3, {})
    ok(r["outcome"] == "INACTIVE_CARD", r)


def closed_visit():
    """บัตรที่ยังผูกกับรายการที่ปิดแล้ว: ไม่ลง ESI ให้รายการเก่า"""
    uid, enc = patient(3)
    seen = tap(uid)
    psql(f"update app.encounter set status='closed' where id='{enc}'")
    r = record(uid, 1, seen, confirmed=True)
    ok(r["outcome"] == "CLOSED_VISIT" and esis(enc) == "3", r["outcome"])


def one_card_one_patient():
    """ฐานข้อมูลไม่ยอมให้บัตรใบเดียวมีผู้ป่วยเปิดอยู่ 2 ราย แม้โค้ดชั้นบนพลาด"""
    uid, _ = patient(3)
    other = no_card()
    psql(f"insert into app.nfc_assignment(card_id,encounter_id) select id,'{other}' from app.nfc_card where uid='{uid}'", check=False)
    ok(not cards_of(other), "two patients on one card")


def link_busy_card():
    """เชื่อมเคสไม่มีบัตรกับบัตรที่มีผู้ป่วยคัดกรองแล้ว: ต้องไม่รวมคนละคน"""
    enc = no_card(1)
    uid, other = patient(4)
    r = link(enc, uid, tap(uid), confirmed=True)
    ok(r["outcome"] == "CARD_IN_USE" and esis(other) == "4", (r["outcome"], esis(other)))


def link_merge_confirm():
    """บัตรที่จุดแรกรับเปิดไว้แล้ว: ต้องยืนยันก่อนรวม"""
    enc, uid = no_card(1), new_card()
    psql(f"select app.registration_open_temporary_visit('{uid}','er')")
    r = link(enc, uid, tap(uid))
    ok(r["outcome"] == "CONFIRM_REQUIRED", r["outcome"])


def link_stale():
    """บัตรถูกใช้กับรายอื่นหลังแตะแต่ก่อนกดเชื่อม"""
    enc, uid = no_card(1), new_card()
    seen = tap(uid)
    psql(f"select app.registration_open_temporary_visit('{uid}','er')")
    r = link(enc, uid, seen, confirmed=True)
    ok(r["outcome"] == "STALE", r["outcome"])


def link_twice():
    """เชื่อมเคสเดียวกับบัตร 2 ใบ: ใบที่สองต้องไม่ผ่าน"""
    enc, a, b = no_card(1), new_card(), new_card()
    ok(link(enc, a, tap(a))["ok"])
    r = link(enc, b, tap(b))
    ok(r["outcome"] == "ALREADY_LINKED" and cards_of(enc) == a, (r["outcome"], cards_of(enc)))


def link_keeps_time():
    """เชื่อมบัตรทีหลังแล้วเวลาคัดกรองเดิมไม่เปลี่ยน และบันทึกว่าเชื่อมย้อนหลัง"""
    enc, uid = no_card(1, triaged_at=ago(minutes=20)), new_card()
    t = psql(f"select triaged_at from app.triage_record where encounter_id='{enc}'")
    psql(f"select app.registration_open_temporary_visit('{uid}','er', now() - interval '30 minutes')")
    r = link(enc, uid, tap(uid), confirmed=True)
    ok(r["ok"], r)
    ok(psql(f"select triaged_at::text||time_quality from app.triage_record where encounter_id='{r['encounter_id']}'") == t + "backfilled", "time changed")


def switch_stale():
    """สองจอเปลี่ยนบัตรรายเดียวกัน: จอที่ค้างค่าเก่าต้องไม่ทับ"""
    _, enc = patient(3)
    seen = case(enc)
    b, c = new_card(), new_card()
    ok(switch(enc, b, seen)["ok"])
    r = switch(enc, c, seen)
    ok(r["outcome"] == "STALE" and cards_of(enc) == b, (r["outcome"], cards_of(enc)))


def switch_busy_card():
    """เปลี่ยนไปใช้บัตรที่ผู้ป่วยอื่นถืออยู่: ต้องไม่ผ่านและบัตรเดิมยังอยู่ครบ"""
    a, enc = patient(3)
    b, other = patient(4)
    r = switch(enc, b, case(enc))
    ok(r["outcome"] == "CARD_IN_USE" and cards_of(enc) == a and cards_of(other) == b, r["outcome"])


def switch_confirm():
    """เปลี่ยนบัตรต้องยืนยันว่าเป็นผู้ป่วยรายเดียวกัน"""
    a, enc = patient(3)
    r = switch(enc, new_card(), case(enc), confirmed=False)
    ok(r["outcome"] == "CONFIRM_REQUIRED" and cards_of(enc) == a, r["outcome"])


def lost_card_off():
    """แจ้งบัตรหายแล้วใบเดิมต้องแตะไม่ได้"""
    a, enc = patient(3)
    ok(switch(enc, new_card(), case(enc), "lost")["ok"])
    ok(tap(a).get("outcome") == "INACTIVE_CARD", "lost card still works")


def switch_releases_old():
    """เปลี่ยนบัตรแล้วผู้ป่วยมีบัตรเดียว ประวัติและ ESI เดิมอยู่ครบ"""
    _, enc = patient(2)
    b = new_card()
    ok(switch(enc, b, case(enc), "swap")["ok"])
    ok(cards_of(enc) == b and esis(enc) == "2", (cards_of(enc), esis(enc)))


def case_stale():
    """ประเมินซ้ำจากรายการด้วยค่าที่เก่าแล้ว"""
    enc = no_card(2)
    seen = case(enc)["encounter"]["current_acuity"]
    ok(post("record-case", encounter_id=enc, esi=3, expected_acuity=seen, confirmed=True)["ok"])
    r = post("record-case", encounter_id=enc, esi=5, expected_acuity=seen, confirmed=True)
    ok(r["outcome"] == "STALE" and esis(enc) == "2,3", (r["outcome"], esis(enc)))


def case_confirm():
    """ประเมินซ้ำโดยเลือกจากรายการต้องยืนยันรายเดียวกันเสมอ"""
    enc = no_card(2)
    r = post("record-case", encounter_id=enc, esi=3, expected_acuity="ESI-2")
    ok(r["outcome"] == "CONFIRM_REQUIRED" and esis(enc) == "2", r["outcome"])


def no_card_distinct():
    """ผู้ป่วยไม่มีบัตร 2 รายพร้อมกัน ESI เดียวกัน: ได้คนละรหัส T ไม่รวมกัน"""
    with ThreadPoolExecutor(2) as ex:
        a, b = ex.map(lambda _: post("record-no-card", esi=2), range(2))
    ok(a.get("ok") and b.get("ok") and a["encounter"]["temp_code"] != b["encounter"]["temp_code"], (a, b))
    rows = {x["encounter_id"]: x["temp_code"] for x in req("/api/triage/open-cases")["cases"]}
    ok(rows.get(a["encounter_id"]) and rows.get(b["encounter_id"]), "not listed")


def no_silent_wait():
    """เคสไม่มีบัตรต้องอยู่ในรายการรอเชื่อมบัตรจนกว่าจะเชื่อม"""
    enc = no_card(3)
    ok(any(x["encounter_id"] == enc and not x["card_label"] for x in req("/api/triage/open-cases")["cases"]), "missing from list")


def list_no_pii():
    """รายการบนจอรวมต้องไม่มี HN หรือ VN"""
    enc = no_card(3)
    psql(f"update app.encounter set pending_hn='000099999' where id='{enc}'")
    ok("000099999" not in json.dumps(req("/api/triage/open-cases")) + json.dumps(req("/api/triage/recent")), "HN in list")


def log_no_pii():
    """ฐานข้อมูลปฏิเสธรายการ: log ต้องไม่มี HN และหน้าจอต้องไม่บอกว่าสำเร็จ"""
    uid, enc = patient(3)
    hn = "0000" + str(uuid.uuid4().int)[:5]
    psql(f"update app.encounter set pending_hn='{hn}' where id='{enc}'; "
         "alter table app.encounter add constraint guard_fault check (current_acuity is distinct from 'ESI-1') not valid")
    try:
        r = record(uid, 1, tap(uid), confirmed=True)
    finally:
        psql("alter table app.encounter drop constraint guard_fault")
    p = subprocess.run(["docker", "logs", "--since", "20s", APP], capture_output=True, text=True)
    ok(r["outcome"] == "ERROR" and esis(enc) == "3", (r, esis(enc)))
    ok(hn not in p.stdout + p.stderr, "HN written to the log")
    ok("guard_fault" in p.stdout, "log lost the reason")


def colour_card(level):
    uid = new_card()
    psql(f"update app.nfc_card set esi_level={level} where uid='{uid}'")
    return uid


def colour_mismatch():
    """บัตรแดงกับ ESI 3: ต้องไม่บันทึกอะไรเลยจนกว่าจะยืนยันสีที่ถูกต้อง"""
    uid = colour_card(1)
    for ack in (None, 3):
        r = record(uid, 3, tap(uid), card_level_ack=ack)
        ok(r["outcome"] == "CONFIRM_REQUIRED" and r["card_level"] == 1 and tap(uid)["encounter"] is None, r)
    r = record(uid, 3, tap(uid), card_level_ack=1)
    ok(r["ok"] and esis(r["encounter_id"]) == "3", r)


def colour_logged():
    """ยืนยันใช้บัตรผิดสี: ต้องมีประวัติให้ตรวจย้อนหลังได้"""
    uid = colour_card(1)
    r = record(uid, 3, tap(uid), card_level_ack=1)
    n = psql(f"select count(*) from app.encounter_event where encounter_id='{r['encounter_id']}' and event_type='card_colour_mismatch'")
    ok(n == "1", n)


def revision():
    """ESI 3 เปลี่ยนเป็น 2 แล้วกลับเป็น 3: จอที่โหลดไว้ก่อนต้องบันทึกทับไม่ได้"""
    uid, enc = patient(3)
    old = tap(uid)
    ok(record(uid, 2, tap(uid), confirmed=True)["ok"] and record(uid, 3, tap(uid), confirmed=True)["ok"])
    r = record(uid, 5, old, confirmed=True, expected_revision=old["encounter"]["revision"])
    ok(r["outcome"] == "STALE" and esis(enc) == "3,2,3", (r["outcome"], esis(enc)))


def set_hn(enc, hn):
    psql(f"update app.encounter set pending_hn='{hn}', registration_status='pending_vn' where id='{enc}'")


def link_other_hn():
    """เคสกับบัตรมี HN คนละเลข: ห้ามรวม แม้กดยืนยัน"""
    enc, uid = no_card(1), new_card()
    other = json.loads(psql(f"select app.registration_open_temporary_visit('{uid}','er')"))["encounter_id"]
    set_hn(enc, "000011111")
    set_hn(other, "000022222")
    r = link(enc, uid, tap(uid), confirmed=True)
    ok(r["outcome"] == "IDENTITY_MISMATCH" and not esis(other), (r["outcome"], esis(other)))


def link_loses_hn():
    """เคสมี HN แต่รายการของบัตรยังไม่มี: ห้ามรวมจน HN หาย"""
    enc, uid = no_card(1), new_card()
    psql(f"select app.registration_open_temporary_visit('{uid}','er')")
    set_hn(enc, "000011111")
    r = link(enc, uid, tap(uid), confirmed=True)
    ok(r["outcome"] == "CARD_IN_USE", r["outcome"])


def bind(uid, hn, **kw):
    return post("bind", **{"card_uid": uid, "hn": hn, "vn": None, "identity_verified": True, "allow_pending_vn": True, **kw})


def bind_unverified():
    """บันทึก HN ไว้ก่อนโดยไม่ยืนยันตัวตน: ต้องไม่บันทึก"""
    uid, enc = patient(3)
    r = bind(uid, "000012345", identity_verified=False)
    ok(not r.get("ok") and psql(f"select verified_at is null and pending_hn is null from app.encounter where id='{enc}'") == "t", r)


def bind_text_false():
    """ค่ายืนยันตัวตนที่ส่งมาเป็นข้อความ "false" ต้องไม่ถือว่ายืนยัน"""
    uid, enc = patient(3)
    r = bind(uid, "000012345", identity_verified="false")
    ok(not r.get("ok") and psql(f"select verified_at is null from app.encounter where id='{enc}'") == "t", r)


def bind_key_reuse():
    """รหัสคำขอเดิมแต่ HN ใหม่: ห้ามตอบว่าสำเร็จ"""
    uid, enc = patient(3)
    k = key()
    ok(bind(uid, "000012345", idempotency_key=k)["ok"])
    r = bind(uid, "000099999", idempotency_key=k)
    ok(r["outcome"] == "DUPLICATE_REQUEST", r)


def bind_new_patient():
    """บัตรถูกใช้กับรายใหม่ระหว่างจอค้าง: HN ต้องไม่ลงรายใหม่"""
    uid, enc = patient(3)
    leave(uid, enc)
    new = record(uid, 4, tap(uid))["encounter_id"]
    r = bind(uid, "000012345", expected_encounter_id=enc)
    ok(r["outcome"] == "STALE" and psql(f"select pending_hn is null from app.encounter where id='{new}'") == "t", r)


def leave(uid, enc):
    r = post("depart", card_uid=uid, expected_encounter_id=enc, disposition="discharge")
    ok(r.get("ok"), r)


def undo_wrong_card():
    """ยกเลิกจำหน่ายด้วยบัตรว่างใบอื่น: ต้องไม่ผ่าน"""
    uid, enc = patient(3)
    leave(uid, enc)
    r = post("undo-depart", encounter_id=enc, card_uid=new_card())
    ok(r["outcome"] == "WRONG_CARD" and not cards_of(enc), r)


def undo_replay():
    """รหัสยกเลิกเดิมหลังจำหน่ายครั้งที่สอง: ห้ามตอบว่าเปิดเคสแล้วทั้งที่ยังปิด"""
    uid, enc = patient(3)
    k = key()
    leave(uid, enc)
    ok(post("undo-depart", encounter_id=enc, card_uid=uid, idempotency_key=k)["ok"])
    leave(uid, enc)
    r = post("undo-depart", encounter_id=enc, card_uid=uid, idempotency_key=k)
    ok(not r.get("ok") and not cards_of(enc), r)


def purge_keeps_open():
    """ลบข้อมูลเก่าตามกำหนด: เคสที่ยังเปิดอยู่ต้องไม่ถูกลบ"""
    _, enc = patient(3)
    age(enc, 24 * 120)
    psql("select app_private.purge_expired(90)")
    ok(psql(f"select status from app.encounter where id='{enc}'") == "open", "open case deleted")
    psql(f"update app.encounter set arrived_at=now() where id='{enc}'")


def origin_of(enc):
    return psql(f"select coalesce(origin, '-') from app.encounter where id='{enc}'")


def origin_kept():
    """ประเมินซ้ำโดยเลือกที่มาอื่น: ค่าที่มีคนเลือกไว้แล้วต้องไม่ถูกทับ"""
    uid = new_card()
    enc = record(uid, 3, tap(uid), origin="opd")["encounter_id"]
    r = record(uid, 2, tap(uid), confirmed=True, origin="walk_in")
    ok(r["ok"] and origin_of(enc) == "opd", r)


def origin_closed():
    """แก้ที่มาของเคสที่จำหน่ายแล้ว: ต้องไม่ผ่าน"""
    uid, enc = patient(3)
    leave(uid, enc)
    r = post("origin", encounter_id=enc, origin="opd")
    ok(r["outcome"] == "CLOSED_VISIT" and origin_of(enc) == "-", r)


def origin_logged():
    """ทุกครั้งที่เปลี่ยนที่มาต้องมีประวัติว่าเปลี่ยนจากอะไรเป็นอะไร"""
    _, enc = patient(3)
    post("origin", encounter_id=enc, origin="opd")
    post("origin", encounter_id=enc, origin="walk_in")
    got = psql(f"select string_agg(coalesce(old_value,'-')||'>'||new_value, ' ' order by created_at) from app.encounter_event where encounter_id='{enc}' and event_type='er_origin_set'")
    ok(got == "->opd opd>walk_in", got)


def origin_merge():
    """รวมเคสไม่มีบัตรเข้ากับรายการของบัตร: ที่มาต้องตามไปด้วย"""
    uid = new_card()
    psql(f"select app.registration_open_temporary_visit('{uid}','er')")
    src = no_card(3, origin="opd")
    r = link(src, uid, tap(uid), confirmed=True)
    ok(r["ok"] and r["encounter_id"] != src and origin_of(r["encounter_id"]) == "opd", r)


# ---- duplicate cases. This instance has no login per person, so the web refuses them and the database is asked directly.
def cut(src, tgt, **kw):
    v = {"revision": f"(select max(seq) from app.triage_record where encounter_id='{src}')", "confirmed": "true", "key": key(), **kw}
    return json.loads(psql(f"select app.er_mark_duplicate('{WS}','{src}','{tgt}',{v['revision']},{v['confirmed']},'{v['key']}')"))


def uncut(src):
    return json.loads(psql(f"select app.er_undo_duplicate('{WS}','{src}','{key()}')"))


def counted(enc):
    return psql(f"select status='open' and merged_into is null from app.encounter where id='{enc}'") == "t"


def dup_needs_login():
    """Without a login per person nobody can cut a case out of the totals"""
    a, b = no_card(3), no_card(3)
    r = post("duplicate", encounter_id=a, duplicate_of=b, expected_revision=case(a)["encounter"]["revision"], confirmed=True)
    ok(r["outcome"] == "STAFF_LOGIN_OFF" and counted(a), r)


def dup_keeps_carded():
    """A case with a card in use cannot be cut"""
    a, b = patient(3)[1], no_card(3)
    ok(not cut(a, b)["ok"] and counted(a), "carded case left the totals")


def dup_confirm():
    """Cutting needs an explicit confirmation"""
    a, b = no_card(3), no_card(3)
    ok(not cut(a, b, confirmed="false")["ok"] and counted(a), "cut without confirmation")


def dup_stale():
    """Re-triaged on another screen: the old screen cannot cut it"""
    a, b = no_card(3), no_card(3)
    old = psql(f"select max(seq) from app.triage_record where encounter_id='{a}'")
    ok(post("record-case", encounter_id=a, esi=1, confirmed=True, expected_acuity="ESI-3")["ok"], "re-triage")
    ok(not cut(a, b, revision=old)["ok"] and counted(a), "cut from an old screen")


def dup_chain():
    """The kept case must itself still be in the totals"""
    a, b, c = no_card(3), no_card(3), no_card(3)
    ok(cut(a, b)["ok"], "first cut")
    ok(not cut(c, a)["ok"] and counted(c), "cut into a case that is already gone")


def dup_keeper_stays():
    """A case that others were cut into cannot be cut itself"""
    a, b, c = no_card(3), no_card(3), no_card(3)
    ok(cut(a, b)["ok"], "first cut")
    ok(not cut(b, c)["ok"] and counted(b), "the kept case left the totals")


def dup_other_person():
    """Two different HNs are never one patient"""
    a, b = no_card(3), no_card(3)
    psql(f"update app.encounter set pending_hn='000012345' where id='{a}'; update app.encounter set pending_hn='000099999' where id='{b}'")
    ok(not cut(a, b)["ok"] and counted(a), "different HNs merged")


def dup_far():
    """Arrivals more than 12 hours apart are not one visit"""
    a, b = no_card(3), no_card(3)
    psql(f"update app.encounter set arrived_at=arrived_at - interval '13 hours' where id='{b}'")
    ok(not cut(a, b)["ok"] and counted(a), "13 hours apart")


def dup_race():
    """Two head nurses cut A into B and B into A at once: one patient must stay"""
    a, b = no_card(3), no_card(3)
    with ThreadPoolExecutor(2) as ex:
        # the first holds its transaction open for a second after it has cut
        first = ex.submit(psql, f"begin; select app.er_mark_duplicate('{WS}','{a}','{b}',(select max(seq) from app.triage_record where encounter_id='{a}'),true,'{key()}'); select pg_sleep(1.2); commit;")
        time.sleep(0.5)
        second = cut(b, a)
        first.result()
    ok(not second["ok"] and counted(a) + counted(b) == 1, f"left in the totals: {counted(a) + counted(b)}")


def dup_origin_stays():
    """Cutting a case changes nothing in the case that is kept"""
    a, b = no_card(3, origin="opd"), no_card(3)
    ok(cut(a, b)["ok"] and origin_of(b) != "opd", "origin was copied")


def dup_replay():
    """After an undo, the old request must not answer that the case is cut"""
    a, b, k = no_card(3), no_card(3), key()
    ok(cut(a, b, key=k)["ok"] and uncut(a)["ok"], "cut and undo")
    ok(not cut(a, b, key=k)["ok"] and counted(a), "says cut, but the case is open")


def dup_undo_only_cut():
    """Undo opens cut cases only, not one that was merged when a card was linked"""
    uid = new_card()
    psql(f"select app.registration_open_temporary_visit('{uid}','er')")
    a = no_card(3)
    ok(link(a, uid, tap(uid), confirmed=True)["ok"], "merge")
    ok(not uncut(a)["ok"] and not counted(a), "a merged case came back")


def dup_undo_day():
    """Undo ends after 24 hours"""
    a, b = no_card(3), no_card(3)
    ok(cut(a, b)["ok"], "cut")
    psql(f"update app.encounter set duplicate_marked_at=now() - interval '25 hours' where id='{a}'")
    ok(not uncut(a)["ok"] and not counted(a), "yesterday's totals changed")


def late_depart(uid, **kw):
    enc = tap(uid)["encounter"]["id"]
    psql(f"update app.encounter set arrived_at=now() - interval '3 hours' where id='{enc}'")
    return post("depart", card_uid=uid, expected_encounter_id=enc, disposition="discharge", **kw)


def late_reason():
    """Over 2 hours in ER: no discharge without a reason"""
    uid, enc = patient(3)
    ok(late_depart(uid)["outcome"] == "DELAY_REASON_REQUIRED" and cards_of(enc), "saved without a reason")


def late_other_detail():
    """'Other' without a detail tells the ward nothing: refused, a full stop is not a detail"""
    uid, enc = patient(3)
    for note in (None, ".", "-"):
        r = late_depart(uid, delay_reason="other", note=note)
        ok(r["outcome"] == "DELAY_NOTE_REQUIRED" and cards_of(enc), r)


def late_note_number():
    """An HN or phone number typed in the detail is never stored"""
    uid, enc = patient(3)
    r = late_depart(uid, delay_reason="other", note="รอญาติ HN 000012345")
    ok(r["outcome"] == "DELAY_NOTE_NUMBER" and psql(f"select delay_note is null from app.encounter where id='{enc}'") == "t", r)


def bed_listed_only():
    """A bed that is not in LINK_ER_BEDS (a name, an HN) is never stored"""
    r = post("record-no-card", esi=1, bed_label="นายสมมติ 000012345")
    ok(r["ok"] and r["encounter"]["bed_label"] is None and r["bed_ignored"], r)


def bed_never_blocks():
    """A wrong bed never stops an ESI 1 patient from being saved"""
    r = post("record-no-card", esi=1, bed_label="ก" * 200)
    ok(r["ok"] and r["esi"] == 1, r)


# ---------------------------------------------------------------- guard removal: scenario -> (file, [(old, new)...]) or raw SQL
T, C, S, L, P = "03_triage_esi.sql", "10_er_case_without_tap.sql", "server.py", "12_card_colour.sql", "13_patient_safety.sql"
O, D, R = "14_er_origin.sql", "15_er_duplicate.sql", "17_er_delay_reason.sql"
F = "if false then"
REPLAY = """    if (v_cached->>'ok')::boolean and exists (select 1 from app.encounter where id = p_encounter_id and status = 'closed') then
      return app_private.triage_fail('DUPLICATE_REQUEST', 'ยังไม่ได้เปิดเคส เพราะคำขอนี้เคยใช้ไปแล้วและเคสถูกจำหน่ายอีกครั้ง โหลดหน้าใหม่แล้วลองอีกครั้ง');
    end if;
    return v_cached;
  end if;

  select * into v_card"""
MUTANTS = [
    ("ตรวจค่าที่จอเห็นตรงกับฐาน (แตะบัตร)", stale_card, T, [("if v_enc_id is distinct from p_expected_encounter_id or v_enc->>'current_acuity' is distinct from p_expected_acuity then", F)]),
    ("บังคับยืนยันก่อนประเมินซ้ำ", confirm_retriage, T, [("case when v_enc->>'current_acuity' is not null then 'retriage' end", "null::text")]),
    ("เตือนบัตรค้างเกิน 12 ชั่วโมง", confirm_old_visit, T, [("case when (v_enc->>'is_old')::boolean then 'old_visit' end", "null::text")]),
    ("เตือนบัตรที่อยู่จุดอื่น", confirm_other_location, T, [("case when (v_enc->>'is_other_location')::boolean then 'other_location' end], null)", "null::text], null)")]),
    ("จำคำตอบเดิมของรหัสคำขอ", retry_once, T, [("  if v_cached is null then\n    return null;", "  if true then\n    return null;")]),
    ("ตรวจเนื้อหาคำขอเมื่อรหัสซ้ำ", key_reuse, T, [("if v_cached->>'request_hash' is distinct from p_request_hash then", F)]),
    ("ล็อกบัตรก่อนอ่าน (แตะครั้งแรก)", race_first_tap, T, [("select id into v_card_id from app.nfc_card where uid = app_private.nfc_normalize_uid(p_card_uid) for update;\n  perform 1 from app.encounter e join", "select id into v_card_id from app.nfc_card where uid = app_private.nfc_normalize_uid(p_card_uid);\n  perform 1 from app.encounter e join")]),
    ("ล็อกบัตรและเคสก่อนอ่าน (ประเมินซ้ำ)", race_retriage, T, [("select id into v_card_id from app.nfc_card where uid = app_private.nfc_normalize_uid(p_card_uid) for update;\n  perform 1 from app.encounter e join", "select id into v_card_id from app.nfc_card where uid = app_private.nfc_normalize_uid(p_card_uid);\n  perform 1 from app.encounter e join"), ("where a.card_id = v_card_id and upper_inf(a.period) for update of e;", "where a.card_id = v_card_id and upper_inf(a.period);")]),
    ("ประวัติเพิ่มได้อย่างเดียว", append_only, "sql", "drop trigger triage_record_no_change on app.triage_record"),
    ("กติกาเวลาย้อนหลัง", time_rules, T, [("    when p_at is null then null\n", "    when true then null\n")]),
    ("ไม่แตะเวลามาถึงตอนประเมินซ้ำ", arrival_kept, T, [("set current_acuity = 'ESI-' || p_esi where", "set current_acuity = 'ESI-' || p_esi, arrived_at = p_triaged_at where")]),
    ("เก็บค่าเดิมไว้ในประวัติ", history_kept, T, [("values (p_encounter_id, p_esi, v_old,", "values (p_encounter_id, p_esi, null,")]),
    ("ปฏิเสธบัตรที่ปิดใช้งาน", disabled_card, T, [("if not v_card.active then", F)]),
    ("ปฏิเสธรายการที่ปิดแล้ว", closed_visit, T, [("if v_enc.id is not null and v_enc.status <> 'open' then", F)]),
    ("หนึ่งบัตรต่อหนึ่งผู้ป่วยในฐานข้อมูล", one_card_one_patient, "sql", "alter table app.nfc_assignment drop constraint nfc_assignment_card_id_period_excl"),
    ("ห้ามเชื่อมกับบัตรที่มีผู้ป่วยแล้ว", link_busy_card, P, [("  if v_target->>'current_acuity' is not null then", "  " + F)]),
    ("บังคับยืนยันก่อนรวมรายการ", link_merge_confirm, P, [("  if not coalesce(p_confirmed, false) then\n    return app_private.triage_fail('CONFIRM_REQUIRED', 'บัตรนี้จุดแรกรับ", "  if false then\n    return app_private.triage_fail('CONFIRM_REQUIRED', 'บัตรนี้จุดแรกรับ")]),
    ("ตรวจสถานะบัตรก่อนเชื่อม", link_stale, P, [("if v_target_id is distinct from p_expected_card_encounter_id then", F)]),
    ("เคสหนึ่งเชื่อมบัตรได้ครั้งเดียว", link_twice, P, [("     or exists (select 1 from app.nfc_assignment where encounter_id = v_enc.id and upper_inf(period)) then", "     then")]),
    ("คงเวลาคัดกรองเดิมตอนเชื่อมบัตร", link_keeps_time, P, [("v_src.esi, v_src.triaged_at, 'backfilled'", "v_src.esi, clock_timestamp(), 'observed'")]),
    ("ตรวจบัตรปัจจุบันก่อนเปลี่ยน", switch_stale, C, [("  if (v_ctx->>'card_id')::uuid is distinct from p_expected_card_id then\n    return app_private.triage_fail('STALE', 'บัตรของเคสนี้ถูกเปลี่ยนไปแล้ว ตรวจค่าล่าสุดก่อน', jsonb_build_object('card', v_ctx));\n  end if;\n  if v_new_id", "  if v_new_id"), ("card_id = p_expected_card_id and upper_inf(period);\n  -- ราย", "upper_inf(period);\n  -- ราย")]),
    ("ห้ามเปลี่ยนไปใช้บัตรของผู้ป่วยอื่น", switch_busy_card, C, [("if v_new->'encounter' <> 'null'::jsonb then", F)]),
    ("บังคับยืนยันก่อนเปลี่ยนบัตร", switch_confirm, C, [("  if not coalesce(p_confirmed, false) then\n    return app_private.triage_fail('CONFIRM_REQUIRED', 'ตรวจว่าเป็นผู้ป่วยรายเดียวกันก่อนเปลี่ยนบัตร'", "  if false then\n    return app_private.triage_fail('CONFIRM_REQUIRED', 'ตรวจว่าเป็นผู้ป่วยรายเดียวกันก่อนเปลี่ยนบัตร'")]),
    ("ปิดบัตรที่แจ้งหาย", lost_card_off, C, [("  if p_reason in ('lost', 'damaged') then", "  " + F)]),
    ("ปล่อยบัตรเดิมในรายการเดียวกัน", switch_releases_old, C, [("  update app.nfc_assignment set period = tstzrange(lower(period), v_now, '[)')\n   where encounter_id = p_encounter_id and card_id = p_expected_card_id and upper_inf(period);\n", "")]),
    ("ตรวจค่าล่าสุดเมื่อเลือกจากรายการ", case_stale, C, [("if v_ctx->'encounter'->>'current_acuity' is distinct from p_expected_acuity then", F)]),
    ("บังคับยืนยันเมื่อเลือกจากรายการ", case_confirm, C, [("  if not coalesce(p_confirmed, false) then\n    return app_private.triage_fail('CONFIRM_REQUIRED', 'ตรวจว่าเป็นผู้ป่วยรายเดียวกันก่อนบันทึก',\n                                   jsonb_build_object('confirm', jsonb_build_array('case')", "  if false then\n    return app_private.triage_fail('CONFIRM_REQUIRED', 'ตรวจว่าเป็นผู้ป่วยรายเดียวกันก่อนบันทึก',\n                                   jsonb_build_object('confirm', jsonb_build_array('case')")]),
    ("รหัส T ไม่ซ้ำต่อผู้ป่วย", no_card_distinct, "sql", "alter table app.encounter drop constraint encounter_temp_code_key; create or replace function app_private.guard_probe() returns trigger language plpgsql as $$ begin if new.temp_code is not null then new.temp_code := 'T-SAME'; end if; return new; end $$; create trigger guard_probe before insert on app.encounter for each row execute function app_private.guard_probe()"),
    ("แสดงเคสไม่มีบัตรในรายการเสมอ", no_silent_wait, C, [("where e.status = 'open' and e.merged_into is null and e.current_location in ('er', 'triage');", "where e.status = 'open' and e.merged_into is null and c.label is not null;")]),
    ("ไม่ส่ง HN ไปหน้ารายการ", list_no_pii, C, [("'encounter_id', e.id, 'arrived_at', e.arrived_at, 'esi', t.esi,", "'encounter_id', e.id, 'hn', e.pending_hn, 'arrived_at', e.arrived_at, 'esi', t.esi,")]),
    ("เตือนเมื่อสีบัตรไม่ตรงกับ ESI", colour_mismatch, L, [("if p_ack is distinct from v_card.esi_level then", F)]),
    ("ย้อนการบันทึกเมื่อยังไม่ยืนยันสี", colour_mismatch, S, [("                    conn.rollback()\n                    return row[0]", "                    conn.commit()\n                    return row[0]")]),
    ("เก็บประวัติเมื่อใช้บัตรผิดสี", colour_logged, L, [("'card_colour_mismatch', app_private", "'other', app_private")]),
    ("ไม่เขียน HN ลง log", log_no_pii, S, [('print(f"[triage] database error: {db_error_code(e)}", flush=True)', 'print(f"[triage] database error: {e}", flush=True)')]),
    ("ตรวจลำดับการคัดกรองล่าสุด", revision, P, [("if v_before is distinct from p_expected_revision then", F)]),
    ("ห้ามรวมเคสต่าง HN", link_other_hn, P, [("if v_src_id.hn <> v_tgt_id.hn or v_src_id.vn <> v_tgt_id.vn then", F)]),
    ("ห้ามรวมจน HN หาย", link_loses_hn, P, [("if (v_src_id.hn is not null and v_tgt_id.hn is null) or (v_src_id.vn is not null and v_tgt_id.vn is null) then", F)]),
    ("ต้องยืนยันตัวตนก่อนบันทึก HN", bind_unverified, P, [("if not coalesce(p_identity_verified, false) then", F)]),
    ("ค่ายืนยันต้องเป็น true จริง", bind_text_false, S, [('ws,\n                        hn,\n                        body.get("vn"),\n                        body.get("identity_verified") is True,', 'ws,\n                        hn,\n                        body.get("vn"),\n                        bool(body.get("identity_verified")),')]),
    ("ตรวจ HN เมื่อรหัสคำขอซ้ำ", bind_key_reuse, P, [("then v_cached->>'request_hash' = v_hash", "then true")]),
    ("ตรวจเคสก่อนผูก HN ที่หน้า ER", bind_new_patient, S, [('if expected and (sess.get("encounter") or {}).get("id") != expected:', "if False:")]),
    ("ไม่ทับที่มาที่เลือกไว้แล้ว", origin_kept, O, [("where id = v_id and origin is null;", "where id = v_id;")]),
    ("ห้ามแก้ที่มาของเคสที่ปิดแล้ว", origin_closed, O, [("if v_enc.status <> 'open' or v_enc.merged_into is not null then", F)]),
    ("เก็บประวัติการเปลี่ยนที่มา", origin_logged, O, [("      v_enc.origin, p_origin, 'ws='", "      null, p_origin, 'ws='")]),
    ("ที่มาตามไปเมื่อรวมรายการ", origin_merge, O, [("update app.encounter set origin = new.origin where id = new.merged_into and origin is null;", "update app.encounter set origin = origin where false;")]),
    ("ยกเลิกจำหน่ายต้องใช้บัตรใบเดิม", undo_wrong_card, P, [("where a.encounter_id = v_enc.id and a.card_id = v_card.id and upper(a.period) = v_enc.departed_at) then", "where true) then")]),
    ("ไม่ตอบสำเร็จเมื่อเคสถูกปิดอีกครั้ง", undo_replay, P, [(REPLAY, REPLAY.replace("if (v_cached->>'ok')::boolean and exists", "if false and exists"))]),
    ("ไม่ลบเคสที่ยังเปิด", purge_keeps_open, P, [("where e.status = 'closed' and e.arrived_at < v_cutoff", "where e.arrived_at < v_cutoff")]),
    ("ตัดเคสซ้ำต้องเปิดล็อกอินรายคน", dup_needs_login, S, [("if path in SUPERVISOR_PATHS and not STAFF.required(self.command, path, self.point):", "if False:")]),
    ("ห้ามตัดเคสที่มีบัตร", dup_keeps_carded, D, [("when (app_private.er_current_card(p_enc.id)).id is not null then", "when false then")]),
    ("บังคับยืนยันก่อนตัดเคสซ้ำ", dup_confirm, D, [("  if p_confirmed is not true then", "  " + F)]),
    ("จอเก่าตัดเคสที่เพิ่งประเมินใหม่ไม่ได้", dup_stale, D, [("  if (select max(t.seq) from app.triage_record t where t.encounter_id = v_src.id) is distinct from p_expected_revision then", "  " + F)]),
    ("เคสที่เก็บไว้ต้องยังอยู่ในยอด", dup_chain, D, [("    when p_tgt.merged_into is not null then", "    when false then")]),
    ("เคสที่มีเคสอื่นรวมอยู่ตัดไม่ได้", dup_keeper_stays, D, [("when exists (select 1 from app.encounter k where k.merged_into = p_enc.id) then", "when false then")]),
    ("HN ไม่ตรงกันตัดไม่ได้", dup_other_person, D, [("(s.hn is not null and s.hn is distinct from t.hn)", "false")]),
    ("มาถึงห่างกันเกิน 12 ชั่วโมงตัดไม่ได้", dup_far, D, [("> 12 * 3600 then", "> 1200 * 3600 then")]),
    ("ล็อกทั้งสองเคสก่อนตัด", dup_race, D, [("  perform 1 from app.encounter e where e.id in (p_encounter_id, p_duplicate_of) order by e.id for update;\n", "")]),
    ("ตัดเคสซ้ำแล้วเคสที่เก็บไว้ไม่เปลี่ยน", dup_origin_stays, D, [("\n                     and new.duplicate_marked_at is null)", ")")]),
    ("เอากลับแล้วคำขอเดิมต้องไม่ตอบว่าสำเร็จ", dup_replay, D, [("if (v_res->>'ok')::boolean and not exists (", "if false and not exists (")]),
    ("เอากลับได้เฉพาะเคสที่ตัดเป็นเคสซ้ำ", dup_undo_only_cut, D, [("if v_enc.id is null or v_enc.duplicate_marked_at is null then", "if v_enc.id is null then")]),
    ("เอากลับได้ภายใน 24 ชั่วโมง", dup_undo_day, D, [("if v_enc.duplicate_marked_at < clock_timestamp() - interval '24 hours' then", F)]),
    ("อยู่เกิน 2 ชั่วโมงต้องมีสาเหตุ", late_reason, R, [("if p_delay is null and p_los_min >= 120 then", F)]),
    ("เลือกอื่นๆ ต้องมีรายละเอียด", late_other_detail, R, [("if p_delay = 'other' and coalesce(p_note, '') !~ '[A-Za-zก-ฮ].*[A-Za-zก-ฮ]' then", F)]),
    ("ไม่เก็บ HN หรือเบอร์โทรในรายละเอียด", late_note_number, R, [("if p_note ~ '[0-9๐-๙]{5}' then", F)]),
    ("เก็บเฉพาะเตียงที่อยู่ในรายชื่อ", bed_listed_only, S, [('bed = er_beds.pick(ER_BEDS, body.get("bed_label"))', 'bed = body.get("bed_label")')]),
    ("เตียงผิดต้องไม่หยุดการบันทึก", bed_never_blocks, S, [('(("reason", 200), ("note", 200))', '(("reason", 200), ("note", 200), ("bed_label", 40))')]),
]
RESTORE = {
    "drop trigger": "",  # the SQL files create it again
    "alter table app.nfc_assignment": "delete from app.nfc_assignment a using app.nfc_assignment b where a.card_id=b.card_id and upper_inf(a.period) and upper_inf(b.period) and lower(a.period)>lower(b.period); alter table app.nfc_assignment add constraint nfc_assignment_card_id_period_excl exclude using gist (card_id with =, period with &&)",
    "alter table app.encounter": "drop trigger guard_probe on app.encounter; drop function app_private.guard_probe(); update app.encounter set temp_code='X-'||id where temp_code='T-SAME'; alter table app.encounter add constraint encounter_temp_code_key unique (temp_code)",
}


def wait_app():
    for _ in range(80):
        try:
            if req("/api/health").get("ok"):
                return
        except Exception:
            pass
        time.sleep(0.25)
    raise SystemExit("app did not come back")


def put_server(text):
    with tempfile.NamedTemporaryFile("w", suffix=".py") as f:
        f.write(text)
        f.flush()
        Path(f.name).chmod(0o644)
        subprocess.run(["docker", "cp", "-q", f.name, f"{APP}:/srv/app/server.py"], check=True, capture_output=True)
    subprocess.run(["docker", "restart", "-t", "1", APP], check=True, capture_output=True)
    wait_app()


def apply(target, change):
    if target == "sql":
        psql(change)
        return
    path = ROOT / ("app/server.py" if target == S else "db/init/" + target)
    text = path.read_text()
    for old, new in change:
        if text.count(old) != 1:
            raise SystemExit(f"guard text found {text.count(old)} times: {old[:90]}")
        text = text.replace(old, new)
    put_server(text) if target == S else psql(text)


def restore(target, change):
    if target == S:
        put_server((ROOT / "app/server.py").read_text())
        return
    if target == "sql":
        extra = next(v for k, v in RESTORE.items() if change.startswith(k))
        if extra:
            psql(extra)
    psql("\n".join(f.read_text() for f in SQL_FILES))


def run(scenario):
    try:
        scenario()
        return None
    except (Broken, KeyError, TypeError) as e:
        return f"{type(e).__name__}: {e}"


def main():
    bad, rows = 0, []
    for name, scenario, target, change in MUTANTS:
        base = run(scenario)
        row = {"guard": name, "scenario": scenario.__name__, "what": scenario.__doc__, "with_guard": base or "PASS"}
        if "--mutate" in sys.argv:
            apply(target, change)
            try:
                broken = run(scenario)
            finally:
                restore(target, change)
            row.update(without_guard=broken or "PASS", caught=bool(broken), after_restore=run(scenario) or "PASS")
        good = not base and row.get("caught", True) and row.get("after_restore", "PASS") == "PASS"
        bad += not good
        rows.append(row)
        print("PASS" if good else "FAIL", scenario.__name__, "" if good and "caught" not in row else "| " + str(row.get("without_guard", base))[:110], flush=True)
    if "--mutate" in sys.argv and not sys.argv[-1].startswith("--"):
        Path(sys.argv[-1]).write_text(json.dumps(rows, ensure_ascii=False, indent=1))
    print(f"\n{len(rows) - bad}/{len(rows)} guards", "proven" if "--mutate" in sys.argv else "hold")
    raise SystemExit(bool(bad))


if __name__ == "__main__":
    main()
