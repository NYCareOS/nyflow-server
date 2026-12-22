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


# ---------------------------------------------------------------- guard removal: scenario -> (file, [(old, new)...]) or raw SQL
T, C, S, L = "03_triage_esi.sql", "10_er_case_without_tap.sql", "server.py", "12_card_colour.sql"
F = "if false then"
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
    ("ห้ามเชื่อมกับบัตรที่มีผู้ป่วยแล้ว", link_busy_card, T, [("  if v_target->>'current_acuity' is not null then", "  " + F)]),
    ("บังคับยืนยันก่อนรวมรายการ", link_merge_confirm, T, [("  if not coalesce(p_confirmed, false) then\n    return app_private.triage_fail('CONFIRM_REQUIRED', 'บัตรนี้จุดแรกรับ", "  if false then\n    return app_private.triage_fail('CONFIRM_REQUIRED', 'บัตรนี้จุดแรกรับ")]),
    ("ตรวจสถานะบัตรก่อนเชื่อม", link_stale, T, [("if v_target_id is distinct from p_expected_card_encounter_id then", F)]),
    ("เคสหนึ่งเชื่อมบัตรได้ครั้งเดียว", link_twice, T, [("     or exists (select 1 from app.nfc_assignment where encounter_id = v_enc.id and upper_inf(period)) then", "     then")]),
    ("คงเวลาคัดกรองเดิมตอนเชื่อมบัตร", link_keeps_time, T, [("v_src.esi, v_src.triaged_at, 'backfilled'", "v_src.esi, clock_timestamp(), 'observed'")]),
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
