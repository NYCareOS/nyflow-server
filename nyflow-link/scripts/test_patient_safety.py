"""Patient-safety batch 1: undo depart, HN mismatch, unverified HN, stale ESI, purge of open cases, one tap one page.
Run ONLY against a throwaway instance with synthetic data. It prints every result and fails at the end,
so the same file shows what is broken before the fix and what holds after it.

usage: python3 scripts/test_patient_safety.py http://127.0.0.1:18787 <db-container> <app-container>
"""
import json
import queue
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor

BASE, DB, APP = sys.argv[1].rstrip("/"), sys.argv[2], sys.argv[3]
WS = "WS-SAFE-" + uuid.uuid4().hex[:5]
TOKEN = subprocess.run(["docker", "exec", APP, "printenv", "BRIDGE_TOKEN"], capture_output=True, text=True).stdout.strip()
passed, failed = 0, []


def check(name, cond, info=""):
    global passed
    if cond:
        passed += 1
        print("PASS", name, flush=True)
    else:
        failed.append(name)
        print("FAIL", name, "|", str(info)[:260], flush=True)


def key():
    return uuid.uuid4().hex


def req(path, payload=None, headers=None):
    r = urllib.request.Request(BASE + path, data=None if payload is None else json.dumps(payload).encode(),
                               headers={"Content-Type": "application/json", **(headers or {})})
    try:
        with urllib.request.urlopen(r, timeout=15) as resp:
            return json.loads(resp.read())
    except urllib.error.HTTPError as e:
        return json.loads(e.read())


def sql(q):
    p = subprocess.run(["docker", "exec", "-i", DB, "sh", "-c", 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qAt -v ON_ERROR_STOP=1'],
                       input=q, capture_output=True, text=True)
    if p.returncode:
        raise SystemExit("SQL failed: " + p.stderr[:400])
    return p.stdout.strip()


def new_card():
    uid = uuid.uuid4().hex[:8].upper()
    sql(f"insert into app.nfc_card(uid,label) values ('{uid}','TEST-{uid}')")
    return uid


def new_visit(hn=None):
    """Synthetic person and visit; HN starts with 99 so it can never look like a real one."""
    hn = hn or "99" + str(uuid.uuid4().int)[:7]
    vn = "VNT" + uuid.uuid4().hex[:9]
    sql(f"insert into app.his_patient(hn,first_name) values ('{hn}','สมมติ') on conflict do nothing;"
        f"insert into app.his_visit(vn,hn,service_point) values ('{vn}','{hn}','ER')")
    return hn, vn


def tap(uid, ws=WS):
    return req("/api/demo/tap", {"workstation_id": ws, "card_uid": uid, "view": "triage"})


def post(path, **body):
    return req("/api/triage/" + path, {"workstation_id": WS, "idempotency_key": key(), **body})


def record(uid, esi, seen, **kw):
    e = seen.get("encounter") or {}
    return post("record", **{"card_uid": uid, "esi": esi, "expected_encounter_id": e.get("id"), "expected_acuity": e.get("current_acuity"),
                             "expected_revision": e.get("revision"), **kw})


def patient(esi=3):
    uid = new_card()
    return uid, record(uid, esi, tap(uid))["encounter_id"]


def depart(uid, enc):
    return post("depart", card_uid=uid, disposition="discharge", expected_encounter_id=enc)


def undo(uid, enc, k):
    return post("undo-depart", card_uid=uid, encounter_id=enc, idempotency_key=k)


def state(enc):
    return sql(f"select e.status||'|'||coalesce((select c.uid from app.nfc_assignment a join app.nfc_card c on c.id=a.card_id where a.encounter_id=e.id and upper_inf(a.period)),'-') from app.encounter e where id='{enc}'")


def identity(enc):
    return sql(f"select e.registration_status||'|'||coalesce(p.hn,e.pending_hn,'-')||'|'||coalesce(e.his_visit_number,'-')||'|'||(e.verified_at is not null) from app.encounter e left join app.patient p on p.id=e.patient_id where e.id='{enc}'")


def esis(enc):
    return sql(f"select string_agg(esi::text, ',' order by seq) from app.triage_record where encounter_id='{enc}'")


def session(uid, ws=WS):
    return req("/api/demo/tap", {"workstation_id": ws, "card_uid": uid})


def bind(sess, hn, vn=None, **kw):
    return req("/api/bind", {"session_id": sess["session_id"], "workstation_id": WS, "hn": hn, "vn": vn, "identity_verified": True,
                             "allow_pending_vn": vn is None, "idempotency_key": key(), **kw})


class Page:
    """An open page: its own event stream plus presence heartbeats."""

    def __init__(self, ws, view):
        self.ws, self.view, self.cid, self.q, ready = ws, view, uuid.uuid4().hex, queue.Queue(), threading.Event()

        def run():
            try:
                with urllib.request.urlopen(f"{BASE}/api/events?ws={ws}&view={view}&cid={self.cid}", timeout=60) as r:
                    ready.set()
                    for line in r:
                        if line.startswith(b"event: ") and line[7:].strip() in (b"triage_tap", b"card_tap", b"card_scan"):
                            self.q.put(line[7:].strip().decode())
            except Exception:
                ready.set()
        threading.Thread(target=run, daemon=True).start()
        ready.wait(5)
        time.sleep(0.15)

    def beat(self, visible=True, activate=False, **kw):
        time.sleep(0.02)
        return req("/api/presence", {"workstation_id": self.ws, "client_id": self.cid, "view": self.view, "visible": visible, "activate": activate, **kw})

    def got(self):
        out = []
        while not self.q.empty():
            out.append(self.q.get())
        return out


def reader(ws, uid):
    r = req("/api/tap", {"workstation_id": ws, "card_uid": uid, "reader": "TEST"}, {"X-Bridge-Token": TOKEN})
    time.sleep(0.4)
    return r


def sessions(ws):
    return sql(f"select count(*) from app.registration_binding_session where workstation_id='{ws}'")


# ------------------------------------------------------------------ 1 ยกเลิกจำหน่าย
uid, enc = patient()
depart(uid, enc)
k = key()
check("1.1 first undo opens the case with its card", undo(uid, enc, k)["ok"] and state(enc) == f"open|{uid}")
r = undo(uid, enc, k)
check("1.2 same request again is a replay while the case is open", r["ok"] and r.get("replayed") and state(enc) == f"open|{uid}", r)
depart(uid, enc)
r = undo(uid, enc, k)
check("1.3 old request after a second depart never reports success on a closed case", r["ok"] == state(enc).startswith("open"), (r, state(enc)))
r = undo(uid, enc, key())
check("1.4 second undo really opens the case", r["ok"] and state(enc) == f"open|{uid}", (r, state(enc)))
depart(uid, enc)
other = new_card()
r = undo(other, enc, key())
check("1.5 undo with another free card is refused", not r["ok"] and state(enc) == "closed|-", (r, state(enc)))
r = post("undo-depart-case", encounter_id=enc)
check("1.6 undo from the list does not drop a card that was just returned", not r["ok"] and state(enc) == "closed|-", (r, state(enc)))
check("1.7 the case's own card still works after refusals", undo(uid, enc, key())["ok"] and state(enc) == f"open|{uid}")
n = post("record-no-card", esi=2)["encounter_id"]
kc = key()
for _ in range(2):
    post("depart-case", encounter_id=n, disposition="discharge")
    r = post("undo-depart-case", encounter_id=n, idempotency_key=kc)
    check("1.8 no-card undo: answer matches the real state", r["ok"] == state(n).startswith("open"), (r, state(n)))
uid, enc = patient()
depart(uid, enc)
k = key()
with ThreadPoolExecutor(6) as ex:
    rs = list(ex.map(lambda _: undo(uid, enc, k), range(6)))
check("1.9 six presses at once: one reopen", all(x["ok"] for x in rs) and sql(f"select count(*) from app.encounter_event where encounter_id='{enc}' and event_type='er_depart_undone'") == "1", rs)

# ------------------------------------------------------------------ 2 รวมเคสต่าง HN


def lost_case(hn=None, vn=None):
    """A bound (or pending) case whose card was lost: open, no card."""
    u, e = patient(2)
    if hn:
        bind(session(u), hn, vn)
    c = req("/api/triage/case?id=" + e)
    post("depart-case", encounter_id=e, disposition="discharge", expected_card_id=c["card_id"], card_result="lost")
    ok = post("undo-depart-case", encounter_id=e)
    assert ok["ok"], ok
    return e


def front_card(hn=None, vn=None):
    """A card the registration point opened for a patient: no ESI yet."""
    u, e = patient(4)
    sql(f"begin; set local nyflow.retention_purge='on'; delete from app.triage_record where encounter_id='{e}'; update app.encounter set current_acuity=null where id='{e}'; commit")
    if hn:
        bind(session(u), hn, vn)
    return u, e


def merge(src, uid):
    e = tap(uid)["encounter"]
    return post("link-card", encounter_id=src, card_uid=uid, expected_encounter_id=e and e["id"], confirmed=True)


(h1, v1), (h2, v2) = new_visit(), new_visit()
s, (u, t) = lost_case(h1), front_card(h2)
r = merge(s, u)
check("2.1 two pending HN that differ cannot merge", r["outcome"] == "IDENTITY_MISMATCH" and state(s) == "open|-" and esis(t) == "", r)
check("2.2 refusal does not show either HN", h1 not in json.dumps(r) and h2 not in json.dumps(r), r)
s, (u, t) = lost_case(h1, v1), front_card(h2, v2)
r = merge(s, u)
check("2.3 two bound cases that differ cannot merge", r["outcome"] == "IDENTITY_MISMATCH" and state(s) == "open|-", r)
h3, v3 = new_visit()
s, (u, t) = lost_case(h3, v3), front_card()
r = merge(s, u)
check("2.4 a known HN is never lost by merging into an unknown case", not r["ok"] and state(s) == "open|-", r)
h4, _ = new_visit()
s, (u, t) = lost_case(h4), front_card(h4)
r = merge(s, u)
check("2.5 same HN still merges", r["ok"] and esis(t) == "2" and state(s) == "closed|-", r)
s, (u, t) = lost_case(), front_card(new_visit()[0])
check("2.6 unknown case still merges into a known one", merge(s, u)["ok"] and esis(t) == "2")
s, c = lost_case(h4), new_card()
r = merge(s, c)
check("2.7 a case with HN still links to a free card", r["ok"] and state(s) == f"open|{c}" and h4 in identity(s), r)

# ------------------------------------------------------------------ 3 ยืนยันตัวตนและรหัสคำขอ
hn, vn = new_visit()
for name, val in (("false", False), ("missing", None), ('text "false"', "false"), ("number 1", 1)):
    u, e = patient()
    r = bind(session(u), hn, identity_verified=val)
    check(f"3.1 saving HN with verified={name} is refused", not r["ok"] and r["outcome"] == "IDENTITY_NOT_VERIFIED" and identity(e) == "temporary|-|-|false", (r, identity(e)))
    r = post("bind", card_uid=u, hn=hn, allow_pending_vn=True, identity_verified=val)
    check(f"3.2 same on the ER page, verified={name}", not r["ok"] and identity(e) == "temporary|-|-|false", (r, identity(e)))
r = bind(session(u), hn, allow_pending_vn="false")
check('3.3 allow_pending_vn="false" is not true', not r["ok"], r)
r = bind(session(u), hn)
check("3.4 verified HN is saved", r["ok"] and identity(e) == f"pending_vn|{hn}|-|true", (r, identity(e)))
hb, vb = new_visit()
u, e = patient()
ss, k = session(u), key()
r1 = bind(ss, hn, idempotency_key=k)
r = bind(ss, hb, idempotency_key=k)
check("3.5 same key with another HN is not answered as success", r1["ok"] and not r["ok"] and identity(e).split("|")[1] == hn, r)
r = bind(ss, hn, idempotency_key=k)
check("3.6 same key, same HN: replay", r["ok"] and r["his_hn"] == hn, r)
r = bind(session(u), hb, vb)
check("3.7 registration can correct the HN after verifying, and the old one is kept in the log",
      r["ok"] and hb in identity(e) and sql(f"select count(*) from app.encounter_event where encounter_id='{e}' and event_type='registration_hn_changed' and old_value='{hn}'") == "1", (r, identity(e)))
u, e = patient()
ss, k = session(u), key()
h5, v5 = new_visit()
with ThreadPoolExecutor(5) as ex:
    rs = list(ex.map(lambda _: bind(ss, h5, v5, idempotency_key=k), range(5)))
check("3.8 five presses at once: all get the one saved answer", all(x["ok"] for x in rs) and v5 in identity(e), rs)
u, e = patient()
other = str(uuid.uuid4())
r = post("bind", card_uid=u, hn=hn, allow_pending_vn=True, identity_verified=True, expected_encounter_id=other)
check("3.9 ER bind refuses when the card now belongs to another case", not r["ok"] and r["outcome"] == "STALE" and identity(e) == "temporary|-|-|false", (r, identity(e)))
h6, v6 = new_visit()
k = key()
b = dict(card_uid=u, hn=h6, vn=v6, identity_verified=True, expected_encounter_id=e, idempotency_key=k)
r1, r2 = post("bind", **b), post("bind", **b)
check("3.10 ER bind retried after a lost reply reports the saved result", r1["ok"] and r2["ok"] and r2["his_vn"] == v6, r2)
u, e = patient()
ss, k = session(u), key()
sql(f"insert into app.registration_idempotency(idempotency_key,actor_id,response) select '{k}', opened_by, jsonb_build_object('ok',true,'outcome','PENDING_VN','encounter_id','{e}','his_hn','{hn}') from app.registration_binding_session where id='{ss['session_id']}'")
check("3.11 answers saved before the upgrade: same HN replays, other HN does not", bind(ss, hn, idempotency_key=k)["ok"] and not bind(ss, hb, idempotency_key=k)["ok"])

# ------------------------------------------------------------------ 4 ESI เปลี่ยนไปกลับ (3 -> 2 -> 3)
uid, enc = patient(3)
old = tap(uid)
record(uid, 2, tap(uid), confirmed=True)
record(uid, 3, tap(uid), confirmed=True)
r = record(uid, 5, old, confirmed=True)
check("4.1 screen from before 3->2->3 cannot overwrite", not r["ok"] and r["outcome"] == "STALE" and esis(enc) == "3,2,3", (r, esis(enc)))
check("4.2 the refusal carries the latest case for the screen", ((r.get("card") or {}).get("encounter") or {}).get("revision") == tap(uid)["encounter"].get("revision") is not None, r)
r = record(uid, 4, tap(uid), confirmed=True)
check("4.3 fresh screen saves", r["ok"] and esis(enc) == "3,2,3,4", r)
n = post("record-no-card", esi=3)["encounter_id"]
old = req("/api/triage/case?id=" + n)["encounter"]


def by_case(esi, e, **kw):
    return post("record-case", **{"encounter_id": n, "esi": esi, "confirmed": True, "expected_acuity": e["current_acuity"], "expected_revision": e.get("revision"), **kw})


for x in (2, 3):
    by_case(x, req("/api/triage/case?id=" + n)["encounter"])
r = by_case(5, old)
check("4.4 same from the open-case list", not r["ok"] and r["outcome"] == "STALE" and esis(n) == "3,2,3" and (r.get("card") or {}).get("by_case"), (r, esis(n)))
e, k = req("/api/triage/case?id=" + n)["encounter"], key()
r1, r2 = by_case(4, e, idempotency_key=k), by_case(4, e, idempotency_key=k)
check("4.5 retry after a lost reply is a replay, not stale", r1["ok"] and r2["ok"] and r2.get("replayed") and esis(n) == "3,2,3,4", r2)
r = by_case(1, req("/api/triage/case?id=" + n)["encounter"], expected_revision="7")
check("4.6 revision must be a number", r["outcome"] == "BAD_REQUEST", r)
uid = new_card()
c = tap(uid)
with ThreadPoolExecutor(6) as ex:
    rs = list(ex.map(lambda i: record(uid, 1 + i % 5, c), range(6)))
check("4.7 six screens at once on a free card: one saved", sum(x["ok"] for x in rs) == 1, rs)

# ------------------------------------------------------------------ 5 ลบข้อมูลเก่า
u_open, e_open = patient(1)
u_late, e_late = patient(2)
u_done, e_done = patient(3)
depart(u_late, e_late)
depart(u_done, e_done)
sql(f"update app.encounter set arrived_at=now()-interval '120 days' where id in ('{e_open}','{e_late}','{e_done}');"
    f"update app.encounter set departed_at=now()-interval '119 days' where id='{e_done}'")
sql("select app_private.purge_expired(90)")
check("5.1 a case that is still open is never purged", state(e_open) == f"open|{u_open}" and esis(e_open) == "1", state(e_open))
check("5.2 a case closed only recently is kept", state(e_late) == "closed|-", state(e_late))
check("5.3 an old closed case is purged", state(e_done) == "", state(e_done))
day = "(now()-interval '120 days') at time zone 'Asia/Bangkok'"
check("5.4 the day summary was saved before the purge", int(sql(f"select summary->'all'->'counts'->>'total' from app.er_daily_summary where day=({day})::date")) >= 3)
sql("select app_private.purge_expired(90)")
check("5.5 a second run changes nothing", state(e_open) == f"open|{u_open}")

# ------------------------------------------------------------------ 6 แตะครั้งเดียว ไปหน้าเดียว
uid, enc = patient()


def pages(*views):
    ws = "WS-ROUTE-" + uuid.uuid4().hex[:6]
    return [ws, *(Page(ws, v) for v in views)]


ws, t, g = pages("triage", "")
g.beat(True, True), g.beat(False), t.beat(True, True)
reader(ws, uid)
a, b = t.got(), g.got()
check("6.1 triage in front: only triage, and no registration session", a == ["triage_tap"] and b == [] and sessions(ws) == "0", (a, b, sessions(ws)))
t.beat(False), g.beat(True, True)
reader(ws, uid)
a, b = t.got(), g.got()
check("6.2 registration in front: only registration", a == [] and b == ["card_tap"], (a, b))
r = t.beat(True)
check("6.3 triage is told another page has the reader", r.get("owner") == "registration" and r.get("mine") is False, r)
ws, t1, t2 = pages("triage", "triage")
t1.beat(True, True), t2.beat(True, True)
reader(ws, uid)
a, b = t1.got(), t2.got()
check("6.4 two triage tabs: only the one used last", a == [] and b == ["triage_tap"], (a, b))
t2.beat(False, leave=True)
reader(ws, uid)
a, b = t1.got(), t2.got()
check("6.5 after that tab leaves, the other one gets it", a == ["triage_tap"] and b == [], (a, b))
ws, g, t = pages("", "triage")
reader(ws, uid)
a, b = t.got(), g.got()
check("6.6 no page in front: exactly one page", len(a) + len(b) == 1 and a == ["triage_tap"] and sessions(ws) == "0", (a, b))
g.beat(True, True), g.beat(False)
reader(ws, uid)
a, b = t.got(), g.got()
check("6.7 all hidden: the page used last", a == [] and b == ["card_tap"], (a, b))
ws, g1, g2 = pages("", "")
g1.beat(True, True)
req("/api/demo/tap", {"workstation_id": ws, "card_uid": uid, "view": "registration"})
time.sleep(0.3)
a, b = g1.got(), g2.got()
check("6.8 demo button on registration: one page", a == ["card_tap"] and b == [], (a, b))

print(f"\nPATIENT_SAFETY {passed} passed, {len(failed)} failed")
raise SystemExit(bool(failed))
