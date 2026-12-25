"""Duplicate ER cases: the head nurse takes a no-card case out of the totals and can put it back.
Run ONLY against a throwaway instance with synthetic data, started with LINK_STAFF_LOGIN=true,
LINK_CODE_ER=11112222, LINK_CODE_REG=33334444, DEMO_MODE=true.

usage: python3 scripts/test_er_duplicate.py http://127.0.0.1:<port> <db-container> <app-container>
"""
import json
import re
import subprocess
import sys
import urllib.error
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor

BASE, DB, APP = sys.argv[1].rstrip("/"), sys.argv[2], sys.argv[3]
WS, RUN = "WS-DUP-TEST", str(uuid.uuid4().int)[:5]
passed = 0


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a):
        return None


opener = urllib.request.build_opener(NoRedirect)


def check(name, cond, info=""):
    global passed
    if not cond:
        raise SystemExit(f"FAIL {name}: {info}")
    passed += 1
    print("PASS", name)


def key():
    return uuid.uuid4().hex


class Browser:
    def __init__(self, point="11112222"):
        self.cookies, self.id = {}, None
        self.raw("/login", f"code={point}".encode())

    def raw(self, path, data=None):
        r = urllib.request.Request(BASE + path, data=data, headers={"Cookie": "; ".join(f"{k}={v}" for k, v in self.cookies.items())})
        try:
            resp = opener.open(r, timeout=20)
        except urllib.error.HTTPError as e:
            resp = e
        for line in resp.headers.get_all("Set-Cookie") or []:
            k, _, v = line.split(";")[0].partition("=")
            self.cookies[k] = v
        return resp.status, resp.read().decode("utf-8-sig")

    def get(self, path):
        return json.loads(self.raw(path)[1])

    def post(self, path, **body):
        return json.loads(self.raw(path if path.startswith("/") else "/api/triage/" + path,
                                   json.dumps({"workstation_id": WS, "idempotency_key": key(), "staff_id": self.id, **body}).encode())[1])


def sql(q):
    p = subprocess.run(["docker", "exec", DB, "sh", "-c", 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qAt -v ON_ERROR_STOP=1 -c "$1"', "_", q],
                       capture_output=True, text=True)
    return (p.stdout + p.stderr).strip()


def person(code, name, pin, *flags):
    out = subprocess.run(["docker", "exec", APP, "python", "staff.py", "add", RUN + code, name, *flags], capture_output=True, text=True).stdout
    b = Browser()
    r = b.post("/api/staff/login", code=RUN + code, pin=re.search(r": (\d{6})$", out, re.M).group(1), new_pin=pin)
    assert r["ok"], (r, out)
    b.id = r["staff"]["id"]
    return b


N = person("11", "พยาบาล ทดสอบ", "482913")
H = person("12", "หัวหน้า ทดสอบ", "605284", "--supervisor")


def nocard(esi=2, **kw):
    r = N.post("record-no-card", esi=esi, **kw)
    assert r["ok"], r
    return r["encounter_id"]


def new_card():
    uid = uuid.uuid4().hex[:8].upper()
    sql(f"insert into app.nfc_card(uid,label) values ('{uid}','TEST-{uid}')")
    return uid


def carded(esi=2, **kw):
    uid = new_card()
    r = N.post("record", card_uid=uid, esi=esi, expected_encounter_id=None, expected_acuity=None, **kw)
    assert r["ok"], r
    return uid, r["encounter_id"]


def case(enc):
    return N.get("/api/triage/case?id=" + enc)


def rev(enc):
    return (case(enc).get("encounter") or {}).get("revision")


def mark(src, tgt, who=None, **kw):
    return (who or H).post("duplicate", **{"encounter_id": src, "duplicate_of": tgt, "expected_revision": rev(src), "confirmed": True, **kw})


def undo(src, who=None, **kw):
    return (who or H).post("undo-duplicate", encounter_id=src, **kw)


def row(enc):
    return sql(f"select to_jsonb(e) from app.encounter e where id='{enc}'")


def live(enc):
    """In the totals, still open, not marked"""
    return sql(f"select status='open' and merged_into is null and duplicate_marked_at is null from app.encounter where id='{enc}'") == "t"


def total():
    return N.get("/api/er/summary")["counts"]["total"]


def opened():
    return {c["encounter_id"] for c in N.get("/api/triage/open-cases")["cases"]}


def trail(enc):
    return sql(f"select string_agg(event_type||':'||coalesce(actor_id::text,'-'), ' ' order by created_at) from app.encounter_event where encounter_id='{enc}' and event_type like 'er_duplicate%'")


# 1 เรื่องจริงที่เจอ: กด ESI แบบไม่ใช้บัตร แล้วแตะบัตรอีกครั้ง เคสที่มีบัตรออกไปแล้ว เหลือ T- ค้าง
start = total()
dup = nocard(2, origin="opd")
uid, kept = carded(2)
card_id = case(kept)["card_id"]
r = N.post("depart-case", encounter_id=kept, disposition="discharge", expected_card_id=card_id, card_result="returned")
check("the carded case left ER, the T- case is stuck", r["ok"] and dup in opened() and total() == start + 2, r)
found = H.get("/api/triage/duplicate-candidates?id=" + dup)
top = next((c for c in found["candidates"] if c["encounter_id"] == kept), None)
check("the departed case is offered, by the label of its returned card", top and top["label"] == f"TEST-{uid}" and top["status"] == "closed" and top["esi"] == 2, found)
check("the list never carries HN or VN, nor the case itself", not re.search(r"hn|vn|visit_number", json.dumps(list(top))) and dup not in [c["encounter_id"] for c in found["candidates"]], list(top))
before_kept, before_dup = row(kept), row(dup)
triage_before = sql(f"select jsonb_agg(to_jsonb(t) order by seq) from app.triage_record t where encounter_id='{dup}'")
r = mark(dup, kept, confirmed=False)
check("needs a confirmation", r["outcome"] == "CONFIRM_REQUIRED" and live(dup), r)
k = key()
r = mark(dup, kept, idempotency_key=k)
check("head nurse takes the duplicate out", r["outcome"] == "DUPLICATE_MARKED" and r["duplicate_of_label"] == f"TEST-{uid}", r)
check("the total drops by exactly one", total() == start + 1 and dup not in opened())
check("the kept case is not changed at all, origin included", row(kept) == before_kept and json.loads(before_kept)["origin"] is None)
check("the triage records of the duplicate stay", sql(f"select jsonb_agg(to_jsonb(t) order by seq) from app.triage_record t where encounter_id='{dup}'") == triage_before)
check("history says who and which case", trail(dup) == f"er_duplicate_marked:{H.id}"
      and sql(f"select entity_id from app.encounter_event where encounter_id='{dup}' and event_type='er_duplicate_marked'") == kept, trail(dup))
listed = {d["encounter_id"]: d for d in N.get("/api/triage/open-cases")["duplicates"]}
check("it moves to the cut list with the name", listed.get(dup, {}).get("marked_by") == "หัวหน้า ทดสอบ" and listed[dup]["duplicate_of_label"] == f"TEST-{uid}", listed)
again = H.post("duplicate", encounter_id=dup, duplicate_of=kept, expected_revision=json.loads(triage_before)[-1]["seq"], confirmed=True, idempotency_key=k)
check("a lost reply sent again writes nothing twice", again["ok"] and again.get("replayed") and trail(dup).count("marked") == 1, again)
r = mark(dup, kept, expected_revision=None)
check("a second press with a new key is refused", r["outcome"] == "CLOSED_VISIT", r)
for path, body in (("record-case", {"esi": 1, "confirmed": True}), ("depart-case", {"disposition": "discharge", "expected_card_id": None}),
                   ("link-card", {"card_uid": new_card(), "expected_encounter_id": None}), ("origin", {"origin": "opd"})):
    r = N.post(path, encounter_id=dup, **body)
    check(f"a cut case cannot be changed by {path}", not r["ok"], r)

# 2 เอากลับ
ku = key()
r = undo(dup, idempotency_key=ku)
strip = lambda t: {a: b for a, b in json.loads(t).items() if a != "updated_at"}
check("undo puts everything back as it was", r["outcome"] == "DUPLICATE_UNDONE" and strip(row(dup)) == strip(before_dup) and total() == start + 2 and dup in opened(), (r, before_dup, row(dup)))
check("undo is in the history too", trail(dup).split() == [f"er_duplicate_marked:{H.id}", f"er_duplicate_undone:{H.id}"], trail(dup))
check("undo sent twice is one undo", undo(dup, idempotency_key=ku).get("replayed") and undo(dup)["outcome"] == "NOT_DUPLICATE" and trail(dup).count("undone") == 1)
r = H.post("duplicate", encounter_id=dup, duplicate_of=kept, expected_revision=json.loads(triage_before)[-1]["seq"], confirmed=True, idempotency_key=k)
check("an old request is not reported as done after an undo", r["outcome"] == "DUPLICATE_REQUEST" and live(dup), r)
check("it can be cut again", mark(dup, kept)["ok"])
r = undo(dup, idempotency_key=ku)
check("an old undo is not reported as done after a new cut", r["outcome"] == "DUPLICATE_REQUEST" and not live(dup), r)
sql(f"update app.encounter set duplicate_marked_at = now() - interval '24 hours 1 minute' where id='{dup}'")
check("undo ends after 24 hours and leaves the list", undo(dup)["outcome"] == "UNDO_EXPIRED" and not live(dup)
      and dup not in [d["encounter_id"] for d in N.get("/api/triage/open-cases")["duplicates"]])

# 3 สิทธิ์
a, b = nocard(3), nocard(3)
check("a nurse who is not head nurse is refused", mark(a, b, N)["outcome"] == "NOT_SUPERVISOR" and undo(a, N)["outcome"] == "NOT_SUPERVISOR" and live(a))
desk = Browser("33334444")
code, _ = desk.raw("/api/triage/duplicate", json.dumps({"workstation_id": WS, "encounter_id": a, "duplicate_of": b, "expected_revision": rev(a), "confirmed": True, "idempotency_key": key()}).encode())
check("the registration desk is refused", code in (401, 403) and live(a), code)
code, _ = Browser().raw("/api/triage/duplicate", json.dumps({"workstation_id": WS, "encounter_id": a, "duplicate_of": b, "expected_revision": rev(a), "confirmed": True, "idempotency_key": key(), "staff_id": H.id}).encode())
check("nobody logged in: refused, whatever the body says", code == 401 and live(a), code)

# 4 เคสที่เลือกผิด
u, c = carded(3)
check("a case with a card cannot be cut", mark(c, a)["outcome"] == "HAS_CARD" and live(c))
check("a case cannot be a duplicate of itself", mark(a, a)["outcome"] == "BAD_REQUEST" and live(a))
check("unknown cases", mark(a, str(uuid.uuid4()))["outcome"] == "NOT_FOUND" and mark(str(uuid.uuid4()), a)["outcome"] == "NOT_FOUND"
      and H.raw("/api/triage/duplicate", json.dumps({"workstation_id": WS, "encounter_id": a, "duplicate_of": "x", "idempotency_key": key(), "staff_id": H.id}).encode())[0] == 400)
old_rev = rev(a)
N.post("record-case", encounter_id=a, esi=2, confirmed=True, expected_acuity="ESI-3", reason="ทดสอบ")
r = mark(a, b, expected_revision=old_rev)
check("re-triaged on another screen meanwhile: refused", r["outcome"] == "STALE" and live(a), r)
check("a request that names no revision is refused", mark(a, b, expected_revision=None)["outcome"] == "STALE" and live(a))
far = nocard(3)
sql(f"update app.encounter set arrived_at = arrived_at - interval '12 hours 5 minutes' where id='{far}'")
ids = [x["encounter_id"] for x in H.get("/api/triage/duplicate-candidates?id=" + a)["candidates"]]
check("cases more than 12 hours apart are neither offered nor accepted", far not in ids and b in ids and mark(a, far)["outcome"] == "TOO_FAR" and live(a))
away = nocard(3)
sql(f"update app.encounter set current_location='opd' where id='{away}'")
check("a case at another point is refused on both sides", mark(a, away)["outcome"] == "NOT_IN_ER" and mark(away, a)["outcome"] == "NOT_IN_ER")
sql(f"update app.encounter set current_location='er' where id='{away}'")
check("cut into b", mark(a, b)["ok"])
d = nocard(3)
check("a case already cut cannot be the one kept", mark(d, a)["outcome"] == "TARGET_GONE" and live(d))
check("a case that others were cut into stays", mark(b, d)["outcome"] == "HAS_DUPLICATE" and live(b))
h1, h2 = nocard(3), nocard(3)
sql(f"update app.encounter set pending_hn='000012345' where id='{h1}'")
check("an HN the kept case lacks is never lost", mark(h1, h2)["outcome"] == "IDENTITY_MISMATCH" and live(h1))
sql(f"update app.encounter set pending_hn='000099999' where id='{h2}'")
check("two different HNs are two patients", mark(h1, h2)["outcome"] == "IDENTITY_MISMATCH" and live(h1)
      and h2 not in [x["encounter_id"] for x in H.get("/api/triage/duplicate-candidates?id=" + h1)["candidates"]])
sql(f"update app.encounter set pending_hn='000012345' where id='{h2}'")
check("the same HN on both is fine", mark(h1, h2)["ok"])

# 5 กดพร้อมกัน
bad = []
for _ in range(8):
    x, y = nocard(4), nocard(4)
    rx, ry = rev(x), rev(y)
    with ThreadPoolExecutor(2) as ex:
        out = [f.result()["ok"] for f in (ex.submit(mark, x, y, expected_revision=rx), ex.submit(mark, y, x, expected_revision=ry))]
    if sum(out) != 1 or live(x) + live(y) != 1:
        bad.append(out)
check("A into B and B into A at once: exactly one wins, one patient stays", not bad, bad)
bad = []
for _ in range(8):
    x, y, card = nocard(4), nocard(4), new_card()
    rx = rev(x)
    with ThreadPoolExecutor(2) as ex:
        m, l = ex.submit(mark, x, y, expected_revision=rx), ex.submit(N.post, "link-card", encounter_id=x, card_uid=card, expected_encounter_id=None)
        m, l = m.result(), l.result()
    if m["ok"] == l["ok"] or live(x) != l["ok"]:
        bad.append((m, l))
check("cutting while a card is being linked: only one happens", not bad, bad[:1])
x, y, k = nocard(4), nocard(4), key()
rx = rev(x)
with ThreadPoolExecutor(6) as ex:
    out = list(ex.map(lambda _: mark(x, y, expected_revision=rx, idempotency_key=k), range(6)))
check("six identical requests at once write one entry", trail(x).count("marked") == 1 and any(o["ok"] for o in out), out)

# 6 เชื่อมบัตรให้เคสที่เก็บไว้ทีหลัง แล้วเอาเคสที่ตัดกลับ
card = new_card()
check("the kept case can still get a card", N.post("link-card", encounter_id=y, card_uid=card, expected_encounter_id=None)["ok"])
check("undo still works after that, both count again", undo(x)["ok"] and live(x) and live(y))

# 7 ลบตามกำหนดเก็บ
p1, p2 = nocard(5), nocard(5)
assert mark(p1, p2)["ok"]
sql(f"update app.encounter set arrived_at = now() - interval '200 days' where id in ('{p1}','{p2}')")
sql("select app_private.purge_expired(90)")
check("retention removes the old cut case but never an open one", sql(f"select string_agg(id::text, ',') from app.encounter where id in ('{p1}','{p2}')") == p2)

# 8 ยอดกับ CSV และฐานข้อมูล
s = N.get("/api/er/summary")
check("origins still add up to the total, screen and CSV", sum(s["by_origin"].values()) == s["counts"]["total"] and f'"{s["counts"]["total"]}"' in N.raw("/api/er/summary.csv")[1], s["counts"])
check("the database refuses a half-marked case", "encounter_duplicate_shape" in sql(f"update app.encounter set duplicate_marked_at=now() where id='{y}'"))
print(f"DUPLICATE_TEST_PASSED {passed}")
