"""NFC Card Management test. Run ONLY against a throwaway instance with synthetic data.

usage: python3 scripts/test_cards.py http://127.0.0.1:18787 <db-container>
"""
import json
import queue
import subprocess
import sys
import threading
import urllib.error
import urllib.request
import uuid

BASE, DB = sys.argv[1].rstrip("/"), sys.argv[2]
WS = "WS-CARD-TEST"
passed = 0


def check(name, cond, info=""):
    global passed
    if not cond:
        raise SystemExit(f"FAIL {name}: {info}")
    passed += 1
    print("PASS", name)


def req(path, payload=None, headers=None):
    r = urllib.request.Request(
        BASE + path,
        data=None if payload is None else json.dumps(payload).encode(),
        headers={"Content-Type": "application/json", **(headers or {})},
    )
    try:
        with urllib.request.urlopen(r, timeout=10) as resp:
            ct = resp.headers.get("Content-Type", "")
            raw = resp.read()
            return resp.status, json.loads(raw) if "json" in ct else raw.decode("utf-8")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read())


def sql(q):
    p = subprocess.run(
        ["docker", "exec", DB, "sh", "-c", 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qAt -v ON_ERROR_STOP=1 -c "$1"', "_", q],
        capture_output=True,
        text=True,
    )
    return (p.stdout + p.stderr).strip()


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


# 1. HTML pages load and link to /cards
code, html_cards = req("/cards")
check("/cards page renders", code == 200 and "จัดการบัตร NFC" in html_cards and "โหมดแตะต่อเนื่อง" in html_cards)
code, html_reg = req("/")
check("/ links to /cards", code == 200 and "/cards" in html_reg)
code, html_tri = req("/triage")
check("/triage links to /cards", code == 200 and "/cards" in html_tri)

# 2. List seeded cards & summary (no PII)
code, lst = req("/api/cards")
check("list seeded cards ok", code == 200 and lst["ok"] and lst["summary"]["total"] >= 4, lst)
check("summary counts add up", lst["summary"]["available"] + lst["summary"]["in_use"] + lst["summary"]["disabled"] == lst["summary"]["total"], lst["summary"])
check("next suggested label starts at N-0001", lst["next_suggested_label"] == "N-0001", lst)
raw_list_str = json.dumps(lst, ensure_ascii=False)
check("zero PII in /api/cards", "000012345" not in raw_list_str and "VN691220001" not in raw_list_str and "ทดสอบ" not in raw_list_str)

# 3. SSE card tap routing when /cards is open (must not open registration session)
sse_cards = Sse(WS, "&view=cards")
sse_reg = Sse(WS, "")
uid1 = "A1B2C3D4"
sessions_before = sql("select count(*) from app.registration_binding_session")
code, tap_res = req("/api/demo/tap", {"workstation_id": WS, "card_uid": uid1, "view": "cards"})
check("new card tap detected", code == 200 and tap_res["ok"] and tap_res["exists"] is False and tap_res["suggested_label"] == "N-0001", tap_res)
ev = sse_cards.wait("card_scan")
check("cards SSE received card_scan", ev is not None and ev["uid"] == uid1 and ev["exists"] is False, ev)
check("registration SSE did not receive card_tap", sse_reg.wait("card_tap", timeout=0.5) is None)
check("no registration session opened", sql("select count(*) from app.registration_binding_session") == sessions_before)

# 4. Register new card with auto-numbering + duplicate UID check
code, reg1 = req("/api/cards/register", {"uid": "a1:b2-c3 d4", "prefix": "N-"})
check("auto-numbered registration works with UID normalization", code == 200 and reg1["ok"] and reg1["card"]["uid"] == "A1B2C3D4" and reg1["card"]["label"] == "N-0001", reg1)
check("next suggested increments to N-0002", reg1["next_suggested_label"] == "N-0002", reg1)

code, dup = req("/api/cards/register", {"uid": "A1B2C3D4"})
check("duplicate UID rejected with existing card info", code == 200 and not dup["ok"] and dup["outcome"] == "DUPLICATE_UID" and dup["card"]["label"] == "N-0001", dup)

# Tap existing card -> reports exists=true
code, tap_dup = req("/api/demo/tap", {"workstation_id": WS, "card_uid": "A1B2C3D4", "view": "cards"})
check("existing card tap reports exists=true", code == 200 and tap_dup["ok"] and tap_dup["exists"] is True and tap_dup["card"]["label"] == "N-0001", tap_dup)

# 5. Batch continuous registration (auto-numbering sequential)
uid2 = "11223344"
uid3 = "5566778899AABB"  # 14-hex UID (7-byte NTAG/Mifare Ultralight)
code, reg2 = req("/api/cards/register", {"uid": uid2, "prefix": "N-"})
code3, reg3 = req("/api/cards/register", {"uid": uid3, "prefix": "N-"})
check("second auto-numbered card is N-0002", reg2["ok"] and reg2["card"]["label"] == "N-0002", reg2)
check("7-byte (14-hex) UID accepted as N-0003", code3 == 200 and reg3["ok"] and reg3["card"]["label"] == "N-0003", reg3)

# 6. Invalid UID & duplicate label rejected
code, bad_uid = req("/api/cards/register", {"uid": "ZZZZ"})
check("invalid UID rejected", code == 200 and not bad_uid["ok"] and bad_uid["outcome"] == "INVALID_UID", bad_uid)
code, dup_lbl = req("/api/cards/register", {"uid": "99887766", "label": "n-0001"})
check("duplicate label (case-insensitive) rejected", code == 200 and not dup_lbl["ok"] and dup_lbl["outcome"] == "DUPLICATE_LABEL", dup_lbl)

# 7. Rename card
card1_id = reg1["card"]["id"]
code, ren = req("/api/cards/rename", {"card_id": card1_id, "label": "N-0100", "reason": "เปลี่ยนสติกเกอร์"})
check("rename card succeeds", code == 200 and ren["ok"] and ren["card"]["label"] == "N-0100", ren)
code, ren_dup = req("/api/cards/rename", {"card_id": card1_id, "label": "N-0002"})
check("rename to duplicate label rejected", code == 200 and not ren_dup["ok"] and ren_dup["outcome"] == "DUPLICATE_LABEL", ren_dup)

# 8. Disable / enable available card
code, dis = req("/api/cards/toggle", {"card_id": card1_id, "active": False, "reason": "บัตรสูญหาย"})
check("disable available card succeeds", code == 200 and dis["ok"] and dis["outcome"] == "DISABLED" and dis["card"]["status"] == "disabled", dis)
code, en = req("/api/cards/toggle", {"card_id": card1_id, "active": True, "reason": "พบบัตรแล้ว"})
check("re-enable card succeeds", code == 200 and en["ok"] and en["outcome"] == "ENABLED" and en["card"]["status"] == "available", en)

# 9. Disabling in-use card requires confirmation (force=true)
in_use_card = next(c for c in lst["cards"] if c["in_use"])
code, dis_warn = req("/api/cards/toggle", {"card_id": in_use_card["id"], "active": False})
check("disable in-use card without force asks confirmation", code == 200 and not dis_warn["ok"] and dis_warn["outcome"] == "CONFIRM_DISABLE_IN_USE", dis_warn)
code, dis_force = req("/api/cards/toggle", {"card_id": in_use_card["id"], "active": False, "force": True, "reason": "หายระหว่างรอตรวจ"})
check("disable in-use card with force succeeds", code == 200 and dis_force["ok"] and dis_force["outcome"] == "DISABLED", dis_force)

# 10. Filter & search
code, f_dis = req("/api/cards?filter=disabled")
check("filter=disabled returns disabled card", code == 200 and any(c["id"] == in_use_card["id"] for c in f_dis["cards"]), f_dis)
code, f_srch = req("/api/cards?search=N-0100")
check("search by label finds renamed card", code == 200 and len(f_srch["cards"]) == 1 and f_srch["cards"][0]["id"] == card1_id, f_srch)

# 11. Audit log is append-only
ev_count = int(sql(f"select count(*) from app.nfc_card_event where card_id = '{card1_id}'"))
check("audit events recorded (register, rename, disable, enable)", ev_count == 4, ev_count)
for q in ("update app.nfc_card_event set note='x'", "delete from app.nfc_card_event", "truncate app.nfc_card_event"):
    check("card_event append-only: " + q.split()[0], "append-only" in sql(q))

# 12. ER Single-Screen Inline HN Binding (/api/triage/bind)
check("/triage contains inline bind UI", "bindBox" in html_tri and "/api/triage/bind" in html_tri)
uid_er = "AABBCCDD"
code, reg_er = req("/api/cards/register", {"uid": uid_er, "prefix": "N-"})
check("register card for ER inline bind", code == 200 and reg_er["ok"], reg_er)
code, tri_res = req("/api/triage/record", {
    "workstation_id": WS,
    "card_uid": uid_er,
    "esi": 2,
    "expected_encounter_id": None,
    "expected_acuity": None,
    "confirmed": False,
    "idempotency_key": uuid.uuid4().hex,
})
check("triage ESI-2 recorded on new card", code == 200 and tri_res["ok"] and tri_res["esi"] == 2, tri_res)
sql("insert into app.his_visit(vn, hn, service_point, visit_type, registered_at) values ('VN691220999', '000099999', 'ER', 'ER', now()) on conflict (vn) do nothing")
code, bind_res = req("/api/triage/bind", {
    "workstation_id": WS,
    "card_uid": uid_er,
    "hn": "000099999",
    "vn": "VN691220999",
    "identity_verified": True,
    "allow_pending_vn": False,
    "idempotency_key": uuid.uuid4().hex,
})
check("inline ER bind succeeds and preserves ESI", code == 200 and bind_res["ok"] and bind_res.get("his_vn") == "VN691220999", bind_res)
enc_state = sql(f"select registration_status, current_acuity, his_visit_number from app.encounter where id = '{tri_res['encounter_id']}'")
check("encounter is bound with ESI-2 and VN691220999", enc_state == "bound|ESI-2|VN691220999", enc_state)
code, bind_again = req("/api/triage/bind", {
    "workstation_id": WS,
    "card_uid": uid_er,
    "hn": "000099999",
    "vn": "VN691220999",
    "identity_verified": True,
    "allow_pending_vn": False,
    "idempotency_key": uuid.uuid4().hex,
})
check("inline ER bind rejects already-bound card", code == 200 and not bind_again["ok"] and bind_again["outcome"] == "ALREADY_BOUND", bind_again)

# 13. ER Departure & Automatic Card Return (/api/triage/depart)
check("/triage contains depart UI", "departBox" in html_tri and "/api/triage/depart" in html_tri)
depart_key = uuid.uuid4().hex
code, dep = req("/api/triage/depart", {
    "workstation_id": WS,
    "card_uid": uid_er,
    "disposition": "discharge",
    "expected_encounter_id": tri_res["encounter_id"],
    "idempotency_key": depart_key,
})
check("ER depart succeeds with LOS and disposition", code == 200 and dep["ok"] and dep["outcome"] == "DEPARTED" and dep["disposition"] == "discharge" and dep["er_los_minutes"] >= 0, dep)
code, dep_replay = req("/api/triage/depart", {
    "workstation_id": WS,
    "card_uid": uid_er,
    "disposition": "discharge",
    "expected_encounter_id": tri_res["encounter_id"],
    "idempotency_key": depart_key,
})
check("ER depart is idempotent on replay", code == 200 and dep_replay["ok"] and dep_replay.get("replayed") is True, dep_replay)
enc_closed = sql(f"select status, disposition, departed_at is not null from app.encounter where id = '{tri_res['encounter_id']}'")
check("encounter closed with departed_at and disposition", enc_closed == "closed|discharge|t", enc_closed)
# Card is immediately available again!
code, card_after = req(f"/api/cards?search={reg_er['card']['label']}")
check("card automatically returned to available", code == 200 and card_after["cards"][0]["status"] == "available" and card_after["cards"][0]["in_use"] is False, card_after)
# Card can be immediately reused for next patient's ESI triage!
code, reuse_res = req("/api/triage/record", {
    "workstation_id": WS,
    "card_uid": uid_er,
    "esi": 3,
    "expected_encounter_id": None,
    "expected_acuity": None,
    "confirmed": False,
    "idempotency_key": uuid.uuid4().hex,
})
check("returned card can immediately start a new ER triage", code == 200 and reuse_res["ok"] and reuse_res["encounter_id"] != tri_res["encounter_id"], reuse_res)

# 14. ER Delay Reason (LOS >= 2h) & Shift Summary (/er-summary, /api/er/summary, /api/er/summary.csv)
# Backdate the reused encounter by 135 minutes so LOS >= 120m
sql(f"update app.encounter set arrived_at = now() - interval '135 minutes' where id = '{reuse_res['encounter_id']}'")
code, dep_req = req("/api/triage/depart", {
    "workstation_id": WS,
    "card_uid": uid_er,
    "disposition": "admit",
    "expected_encounter_id": reuse_res["encounter_id"],
    "idempotency_key": uuid.uuid4().hex,
})
check("LOS >= 2h without delay_reason returns DELAY_REASON_REQUIRED", code == 200 and not dep_req["ok"] and dep_req["outcome"] == "DELAY_REASON_REQUIRED" and dep_req["er_los_minutes"] >= 120, dep_req)
code, dep_ok = req("/api/triage/depart", {
    "workstation_id": WS,
    "card_uid": uid_er,
    "disposition": "admit",
    "expected_encounter_id": reuse_res["encounter_id"],
    "delay_reason": "wait_bed",
    "note": "รอเตียงอายุรกรรม",
    "idempotency_key": uuid.uuid4().hex,
})
check("LOS >= 2h with delay_reason succeeds", code == 200 and dep_ok["ok"] and dep_ok["delay_reason"] == "wait_bed" and dep_ok["er_los_minutes"] >= 120, dep_ok)

code, html_sum = req("/er-summary")
check("/er-summary page renders", code == 200 and "สรุปเวร ER" in html_sum and "คัดลอกสรุปส่งหัวหน้างาน" in html_sum)
code, sum_json = req("/api/er/summary?shift=all")
check("/api/er/summary returns counts, ESI, disposition, LOS, delay_reasons", code == 200 and sum_json["ok"] and sum_json["counts"]["total"] >= 2 and sum_json["los"]["over_2h_count"] >= 1 and any(x["code"] == "wait_bed" for x in sum_json["delay_reasons"]), sum_json)
sum_str = json.dumps(sum_json, ensure_ascii=False)
check("zero PII in /api/er/summary", "000012345" not in sum_str and "VN691220001" not in sum_str and "ทดสอบ" not in sum_str)
code, sum_csv = req("/api/er/summary.csv?shift=all")
check("/api/er/summary.csv downloads with UTF-8 BOM and delay reason", code == 200 and sum_csv.startswith("\ufeff") and "รอเตียง Admit" in sum_csv)

# 14a. ลืมกดจำหน่าย ต้องนับแยกจาก อื่นๆ ทั้งในสรุปและ CSV
def delays():
    return {x["code"]: x["count"] for x in req("/api/er/summary?shift=all")[1]["delay_reasons"]}


uid_f = "F" + uuid.uuid4().hex[:7].upper()
req("/api/cards/register", {"uid": uid_f, "label": "LATE-" + uid_f})
rec_f = req("/api/triage/record", {"workstation_id": WS, "card_uid": uid_f, "esi": 3, "idempotency_key": uuid.uuid4().hex})[1]
sql(f"update app.encounter set arrived_at = now() - interval '130 minutes' where id = '{rec_f['encounter_id']}'")
late = {"workstation_id": WS, "card_uid": uid_f, "disposition": "discharge", "expected_encounter_id": rec_f["encounter_id"]}
before = delays()
r = req("/api/triage/depart", {**late, "delay_reason": "other", "idempotency_key": uuid.uuid4().hex})[1]
check("other without a detail is refused", r["outcome"] == "DELAY_NOTE_REQUIRED" and delays() == before, r)
r = req("/api/triage/depart", {**late, "delay_reason": "forgot_depart", "idempotency_key": uuid.uuid4().hex})[1]
check("forgot to press is saved and counted on its own", r["ok"] and delays() == {**before, "forgot_depart": before.get("forgot_depart", 0) + 1}, (r, before, delays()))
check("CSV shows forgot to press", "สาเหตุเกิน 2 ชม.: ลืมกดจำหน่าย" in req("/api/er/summary.csv?shift=all")[1])

# รอแพทย์ตรวจ กับ รอปรึกษาแพทย์รับ Refer ต้องนับคนละบรรทัด
for reason, label in (("wait_doctor", "รอแพทย์ตรวจ"), ("wait_refer_accept", "รอปรึกษาแพทย์รับ Refer")):
    uid_w = "C" + uuid.uuid4().hex[:7].upper()
    req("/api/cards/register", {"uid": uid_w, "label": "WAIT-" + uid_w})
    rec_w = req("/api/triage/record", {"workstation_id": WS, "card_uid": uid_w, "esi": 3, "idempotency_key": uuid.uuid4().hex})[1]
    sql(f"update app.encounter set arrived_at = now() - interval '130 minutes' where id = '{rec_w['encounter_id']}'")
    before = delays()
    r = req("/api/triage/depart", {"workstation_id": WS, "card_uid": uid_w, "disposition": "refer", "expected_encounter_id": rec_w["encounter_id"],
                                   "delay_reason": reason, "idempotency_key": uuid.uuid4().hex})[1]
    check(f"{reason} is counted on its own", r["ok"] and delays() == {**before, reason: before.get(reason, 0) + 1}, (r, before, delays()))
    check(f"CSV shows {reason}", f'"สาเหตุเกิน 2 ชม.: {label}"' in req("/api/er/summary.csv?shift=all")[1])

# 14b. กลับก่อนตรวจ และ เสียชีวิต ต้องนับแยกจาก OPD ทั้งในสรุปและ CSV
def csv_value(text, label):
    return next((int(line.split('","')[1].strip('"')) for line in text.splitlines() if line.startswith(f'"{label}"')), None)


for disp, label in (("lwbs", "กลับก่อนตรวจ"), ("dead", "เสียชีวิต")):
    uid_d = "D" + uuid.uuid4().hex[:7].upper()
    req("/api/cards/register", {"uid": uid_d, "label": "DISP-" + uid_d})
    rec = req("/api/triage/record", {"workstation_id": WS, "card_uid": uid_d, "esi": 3, "idempotency_key": uuid.uuid4().hex})[1]
    before = req("/api/er/summary?shift=all")[1]["by_disposition"]
    dep_d = req("/api/triage/depart", {"workstation_id": WS, "card_uid": uid_d, "disposition": disp,
                                       "expected_encounter_id": rec["encounter_id"], "idempotency_key": uuid.uuid4().hex})[1]
    after = req("/api/er/summary?shift=all")[1]["by_disposition"]
    check(f"depart as {disp} is saved", dep_d["ok"] and dep_d["disposition"] == disp, dep_d)
    check(f"{disp} adds 1 to its own count only", after == {**before, disp: before[disp] + 1}, (before, after))
    csv_d = req("/api/er/summary.csv?shift=all")[1]
    check(f"CSV shows {disp} on its own line", csv_value(csv_d, label) == after[disp] and csv_value(csv_d, "OPD / คลินิกอื่น") == after["opd"], csv_d)

# 15. Undo ER Departure (/api/triage/undo-depart) & no native dialogs on /cards
undo_key = uuid.uuid4().hex
code, undo_res = req("/api/triage/undo-depart", {
    "workstation_id": WS,
    "encounter_id": reuse_res["encounter_id"],
    "card_uid": uid_er,
    "idempotency_key": undo_key,
})
check("undo-depart succeeds within 15 min window", code == 200 and undo_res["ok"] and undo_res["outcome"] == "DEPART_UNDONE", undo_res)
code, undo_replay = req("/api/triage/undo-depart", {
    "workstation_id": WS,
    "encounter_id": reuse_res["encounter_id"],
    "card_uid": uid_er,
    "idempotency_key": undo_key,
})
check("undo-depart is idempotent on replay", code == 200 and undo_replay["ok"] and undo_replay.get("replayed") is True, undo_replay)
enc_reopened = sql(f"select status, disposition is null, departed_at is null, delay_reason is null from app.encounter where id = '{reuse_res['encounter_id']}'")
check("encounter reopened and departure fields cleared", enc_reopened == "open|t|t|t", enc_reopened)
code, card_rebound = req(f"/api/cards?search={reg_er['card']['label']}")
check("card returned to in_use after undo-depart", code == 200 and card_rebound["cards"][0]["status"] == "in_use" and card_rebound["cards"][0]["in_use"] is True, card_rebound)
ev_undo = sql(f"select count(*) from app.encounter_event where encounter_id = '{reuse_res['encounter_id']}' and event_type = 'er_depart_undone'")
check("undo-depart recorded er_depart_undone audit event", int(ev_undo) >= 1, ev_undo)

# Cannot undo an earlier closed encounter if the card is now in use by another encounter
code, undo_busy = req("/api/triage/undo-depart", {
    "workstation_id": WS,
    "encounter_id": tri_res["encounter_id"],
    "card_uid": uid_er,
    "idempotency_key": uuid.uuid4().hex,
})
check("undo-depart rejected with CARD_IN_USE when card already reused", code == 200 and not undo_busy["ok"] and undo_busy["outcome"] == "CARD_IN_USE", undo_busy)

code, html_cards_now = req("/cards")
check("/cards uses inline action box without native prompt/confirm", code == 200 and "cardActionBox" in html_cards_now and "prompt(" not in html_cards_now and "confirm(" not in html_cards_now)

print(f"\nALL {passed} CARD MANAGEMENT TESTS PASSED")
