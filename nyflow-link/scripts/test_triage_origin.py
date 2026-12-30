"""Optional "sent from" field of the ER triage. Run ONLY against a throwaway instance with synthetic data.

usage: python3 scripts/test_triage_origin.py http://127.0.0.1:18787 <db-container> [<app-container> <INTERNAL_ORIGIN_KEY>]
"""
import json
import subprocess
import sys
import urllib.error
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor

BASE, DB = sys.argv[1].rstrip("/"), sys.argv[2]
APP, ORIGIN_KEY = (sys.argv[3], sys.argv[4]) if len(sys.argv) > 4 else (None, None)
WS = "WS-ORIGIN-TEST"
passed = 0


def check(name, cond, info=""):
    global passed
    if not cond:
        raise SystemExit(f"FAIL {name}: {info}")
    passed += 1
    print("PASS", name)


def raw(path, payload=None):
    r = urllib.request.Request(BASE + path, data=None if payload is None else json.dumps(payload).encode(),
                               headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(r, timeout=10) as resp:
            return resp.status, resp.read().decode("utf-8-sig")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()


def req(path, payload=None):
    code, text = raw(path, payload)
    return code, json.loads(text)


def sql(q):
    p = subprocess.run(["docker", "exec", DB, "sh", "-c", 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qAt -v ON_ERROR_STOP=1 -c "$1"', "_", q],
                       capture_output=True, text=True)
    return (p.stdout + p.stderr).strip()


def key():
    return uuid.uuid4().hex


def post(path, **body):
    return req("/api/triage/" + path, {"workstation_id": WS, "idempotency_key": key(), **body})[1]


def new_card():
    uid = uuid.uuid4().hex[:8].upper()
    sql(f"insert into app.nfc_card(uid,label) values ('{uid}','TEST-{uid}')")
    return uid


def tap(uid):
    return req("/api/demo/tap", {"workstation_id": WS, "card_uid": uid, "view": "triage"})[1]


def record(uid, esi, seen, **kw):
    e = seen.get("encounter") or {}
    return post("record", **{"card_uid": uid, "esi": esi, "expected_encounter_id": e.get("id"), "expected_acuity": e.get("current_acuity"), **kw})


def origin(enc):
    return sql(f"select coalesce(origin,'-') from app.encounter where id='{enc}'")


def log(enc):
    return sql(f"select string_agg(coalesce(old_value,'-')||'>'||coalesce(new_value,'-'), ' ' order by created_at) from app.encounter_event where encounter_id='{enc}' and event_type='er_origin_set'")


def by_origin():
    return req("/api/er/summary")[1]["by_origin"]


start = by_origin()

# 1 ไม่บังคับ: ไม่เลือกก็บันทึกได้ และไม่เดาให้
u, seen = new_card(), None
r = record(u, 3, tap(u))
plain = r["encounter_id"]
check("ESI saves without an origin", r["outcome"] == "RECORDED" and r["encounter"]["origin"] is None and origin(plain) == "-" and not log(plain), r)
r = post("record-no-card", esi=2)
check("no-card ESI saves without an origin", r["ok"] and origin(r["encounter_id"]) == "-")
nocard = r["encounter_id"]

# 2 เลือกพร้อม ESI
u2 = new_card()
seen, k = tap(u2), key()
r = record(u2, 3, seen, origin="opd", idempotency_key=k)
enc = r["encounter_id"]
check("origin saved together with the ESI", r["encounter"]["origin"] == "opd" and origin(enc) == "opd" and log(enc) == "->opd", (r, log(enc)))
sql(f"update app.encounter set origin=null where id='{enc}'")
again = record(u2, 3, seen, origin="opd", idempotency_key=k)
check("a retried ESI does not write the origin again", again.get("replayed") and origin(enc) == "-", again)
check("tapping shows the origin", post("origin", encounter_id=enc, origin="opd")["ok"] and tap(u2)["encounter"]["origin"] == "opd")
r = record(u2, 2, tap(u2), confirmed=True, origin="walk_in")
check("re-triage never overwrites a chosen origin", r["outcome"] == "RETRIAGED" and origin(enc) == "opd", r)
r = record(u2, 1, tap(u2), origin="walk_in")
check("ESI that still needs confirmation writes nothing", r["outcome"] == "CONFIRM_REQUIRED" and origin(enc) == "opd", r)
r = post("record-no-card", esi=2, origin="other_hospital")
oh = r["encounter_id"]
check("no-card ESI with an origin", r["encounter"]["origin"] == "other_hospital" and origin(oh) == "other_hospital", r)

# 3 เลือก แก้ ล้าง ทีหลัง
r = post("origin", encounter_id=plain, origin="other_unit")
check("set later", r["outcome"] == "ORIGIN_SET" and origin(plain) == "other_unit", r)
post("origin", encounter_id=plain, origin="walk_in")
post("origin", encounter_id=plain, origin="walk_in")
post("origin", encounter_id=plain, origin=None)
check("every change is logged once, with old and new", origin(plain) == "-" and log(plain) == "->other_unit other_unit>walk_in walk_in>-", log(plain))
esi = sql(f"select arrived_at,current_acuity from app.encounter where id='{plain}'")
post("origin", encounter_id=plain, origin="opd")
check("arrival and ESI untouched", sql(f"select arrived_at,current_acuity from app.encounter where id='{plain}'") == esi)

# 4 ปฏิเสธค่าผิดและเคสที่แก้ไม่ได้
check("unknown value refused", req("/api/triage/origin", {"workstation_id": WS, "encounter_id": plain, "origin": "OPD", "idempotency_key": key()})[0] == 400)
n = sql("select count(*) from app.triage_record")
check("ESI with a bad origin is refused whole", req("/api/triage/record-no-card", {"workstation_id": WS, "esi": 3, "origin": "x", "idempotency_key": key()})[0] == 400
      and req("/api/triage/record-no-card", {"workstation_id": WS, "esi": 3, "origin": ["opd"], "idempotency_key": key()})[0] == 400
      and sql("select count(*) from app.triage_record") == n)
check("database refuses unknown values too", "encounter_origin_check" in sql(f"update app.encounter set origin='x' where id='{plain}'"))
check("unknown case", post("origin", encounter_id=str(uuid.uuid4()), origin="opd")["outcome"] == "NOT_FOUND"
      and req("/api/triage/origin", {"workstation_id": WS, "encounter_id": "x", "origin": "opd", "idempotency_key": key()})[0] == 400)
gone = post("record-no-card", esi=4)["encounter_id"]
post("depart-case", encounter_id=gone, disposition="discharge", expected_card_id=None)
check("closed case refused", post("origin", encounter_id=gone, origin="opd")["outcome"] == "CLOSED_VISIT" and origin(gone) == "-")
away = post("record-no-card", esi=4)["encounter_id"]
sql(f"update app.encounter set current_location='opd' where id='{away}'")
check("case at another point refused", post("origin", encounter_id=away, origin="opd")["outcome"] == "NOT_IN_ER" and origin(away) == "-")
sql(f"update app.encounter set current_location='er' where id='{away}'")

# 5 เคสไม่มีบัตรแล้วเชื่อมบัตร
post("origin", encounter_id=nocard, origin="opd")
u5 = new_card()
r = post("link-card", encounter_id=nocard, card_uid=u5, expected_encounter_id=None)
check("linking a free card keeps the origin", r["ok"] and tap(u5)["encounter"]["origin"] == "opd", r)
u6 = new_card()
sql(f"select app.registration_open_temporary_visit('{u6}','er')")
src = post("record-no-card", esi=3, origin="opd")["encounter_id"]
target = tap(u6).get("encounter") or {}
r = post("link-card", encounter_id=src, card_uid=u6, expected_encounter_id=target.get("id"), confirmed=True)
merged = r.get("encounter_id")
check("merging into a card opened at registration carries the origin", r["ok"] and merged != src and origin(merged) == "opd" and log(merged) == "->opd", r)

# 6 หน้าจอสองเครื่องกดพร้อมกัน
with ThreadPoolExecutor(6) as ex:
    out = list(ex.map(lambda o: post("origin", encounter_id=plain, origin=o)["outcome"], ["walk_in", "opd", "other_unit"] * 2))
chain = log(plain).split()
check("six at once: no error, unbroken history", set(out) == {"ORIGIN_SET"} and all(a.split(">")[1] == b.split(">")[0] for a, b in zip(chain, chain[1:]))
      and chain[-1].split(">")[1] == origin(plain), (out, chain))

# 7 สรุปเวร, CSV และรายการ
post("origin", encounter_id=plain, origin="other_unit")
now = by_origin()
want = {"walk_in": 0, "opd": 3, "other_unit": 1, "other_hospital": 1, "unspecified": 2}
check("summary counts each origin apart", {k: now[k] - start[k] for k in want} == want, (start, now))
s = req("/api/er/summary")[1]
check("origins and unspecified cover every case", sum(s["by_origin"].values()) == s["counts"]["total"], s)
text = raw("/api/er/summary.csv")[1]
check("CSV has the five rows", all(f'"ส่งมาจาก: {label}","{s["by_origin"][k]}"' in text for k, label in
      (("walk_in", "มาเอง"), ("opd", "OPD"), ("other_unit", "หน่วยอื่น"), ("other_hospital", "รพ.อื่น"), ("unspecified", "ไม่ได้ระบุ"))), text[-600:])
check("open list shows the origin", {c["encounter_id"]: c for c in req("/api/triage/open-cases")[1]["cases"]}[oh]["origin"] == "other_hospital")
sql("insert into app.er_daily_summary(day,summary) values ('2001-01-01', jsonb_build_object('all', app.er_shift_summary('2001-01-01','all') - 'by_origin')) on conflict do nothing")
check("a day purged before this field still opens", "by_origin" not in req("/api/er/summary?date=2001-01-01")[1] and "ส่งมาจาก" not in raw("/api/er/summary.csv?date=2001-01-01")[1])
sql("delete from app.er_daily_summary where day='2001-01-01'")

# 8 ช่องภายในให้ Dashboard: อ่านจากในคอนเทนเนอร์เพราะไม่เปิดพอร์ตออกนอกเครื่อง
if APP:
    ask = ("import sys,urllib.request,urllib.error\nr=urllib.request.Request('http://127.0.0.1:8791'+sys.argv[1],headers={'Authorization':sys.stdin.read()})\n"
           "try:\n x=urllib.request.urlopen(r,timeout=5);print(x.status,x.read().decode())\nexcept urllib.error.HTTPError as e:\n print(e.code,e.read().decode())")

    def inside(path, auth):
        p = subprocess.run(["docker", "exec", "-i", APP, "python", "-c", ask, path], input=auth, capture_output=True, text=True)
        code, _, text = p.stdout.strip().partition(" ")
        return int(code or 0), json.loads(text or "{}")

    code, body = inside("/er-origin", "Bearer " + ORIGIN_KEY)
    check("Dashboard gets the same numbers", code == 200 and body == {"date": s["date"], "by_origin": s["by_origin"]}, (code, body))
    auth = "Bearer " + ORIGIN_KEY
    t0, all0 = (lambda b: (b["triage"], b["counts"]["total"]))(inside("/er-metrics", auth)[1])
    waits = [("ER", 7), ("ER", -5), ("OPD", 20), None]  # minutes from HiWin registration to the ESI; None = no VN yet
    for w in waits:
        case = post("record-no-card", esi=3)["encounter_id"]
        if w:
            hn = "9" + uuid.uuid4().hex[:8]
            sql(f"insert into app.his_patient(hn) values ('{hn}'); insert into app.patient(hn,display_name) values ('{hn}','TEST');"
                f"insert into app.his_visit(vn,hn,service_point,visit_type,registered_at) select 'VN{hn}','{hn}','{w[0]}','{w[0]}',arrived_at - interval '{w[1]} minutes' from app.encounter where id='{case}';"
                f"update app.encounter set registration_status='bound',his_visit_number='VN{hn}',patient_id=(select id from app.patient where hn='{hn}') where id='{case}'")
    t, total = (lambda b: (b["triage"], b["counts"]["total"]))(inside("/er-metrics", auth)[1])
    check("Dashboard triage time runs from HiWin registration, ER visits only, before registration = 0",
          (total - all0, *(t[k] - t0[k] for k in ("n", "le5", "le10", "retro"))) == (4, 2, 1, 2, 0), (t0, t))
    check("wrong or missing key refused", [inside("/er-origin", a) for a in ("", "Bearer x", ORIGIN_KEY)] == [(401, {"ok": False})] * 3)
    check("nothing else is served there", inside("/api/triage/recent", "Bearer " + ORIGIN_KEY)[0] == 404)
    check("not reachable on the public port", raw("/er-origin")[0] == 404)
    ports = json.loads(subprocess.run(["docker", "inspect", APP, "--format", "{{json .HostConfig.PortBindings}}"], capture_output=True, text=True).stdout)
    check("its port is not published", not any(p.startswith("8791") for p in ports or {}), ports)
print(f"ORIGIN_TEST_PASSED {passed}")
