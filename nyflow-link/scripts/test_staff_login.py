"""Per-person login of the ER pages. Run ONLY against a throwaway instance with synthetic data, started with
LINK_STAFF_LOGIN=true, LINK_CODE_ER=11112222, LINK_CODE_REG=33334444, DEMO_MODE=true.

usage: python3 scripts/test_staff_login.py http://127.0.0.1:<port> <db-container>[/<database>] <app-container> [--shift]
--shift: the instance was started with LINK_STAFF_SHIFT=true as well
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
SHIFT = "--shift" in sys.argv
DB, _, DBNAME = DB.partition("/")
WS = "WS-STAFF-TEST"
RUN = str(uuid.uuid4().int)[:5]
passed, typed_pins = 0, []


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


class Browser:
    """One browser with its own cookies, logged in at a point."""
    def __init__(self, point_code="11112222"):
        self.cookies, self.id = {}, None
        if point_code:
            self.raw("/login", f"code={point_code}".encode())

    def raw(self, path, data=None):
        r = urllib.request.Request(BASE + path, data=data, headers={"Cookie": "; ".join(f"{k}={v}" for k, v in self.cookies.items())})
        try:
            resp = opener.open(r, timeout=20)
        except urllib.error.HTTPError as e:
            resp = e
        for line in resp.headers.get_all("Set-Cookie") or []:
            k, _, v = line.split(";")[0].partition("=")
            self.cookies[k] = v
            self.last_cookie = line
        self.headers = resp.headers
        return resp.status, resp.read()

    def req(self, path, body=None, **extra):
        code, raw = self.raw(path, None if body is None else json.dumps({"workstation_id": WS, **body, **extra}).encode())
        return code, json.loads(raw)

    def login(self, code, pin, new_pin=None):
        typed_pins.extend(p for p in (pin, new_pin) if p)
        r = self.req("/api/staff/login", {"code": code, "pin": pin, "new_pin": new_pin})[1]
        if r["ok"]:
            self.id = r["staff"]["id"]
        return r

    def write(self, path, body, **extra):
        return self.req(path, {"idempotency_key": "t-" + uuid.uuid4().hex, "staff_id": self.id, **body}, **extra)


def sql(q):
    p = subprocess.run(["docker", "exec", DB, "sh", "-c", 'psql -U "$POSTGRES_USER" -d "${2:-$POSTGRES_DB}" -qAt -v ON_ERROR_STOP=1 -c "$1"', "_", q, DBNAME], capture_output=True, text=True)
    return (p.stdout + p.stderr).strip()


def cli(*args):
    p = subprocess.run(["docker", "exec", APP, "python", "staff.py", *args], capture_output=True, text=True)
    m = re.search(r": (\d{6})$", p.stdout, re.M)
    return p.returncode, m and m.group(1), p.stdout + p.stderr


def person(name, pin, *flags):
    code = RUN + str(len(typed_pins) + 10)
    rc, temp, out = cli("add", code, name, *flags)
    assert rc == 0, out
    b = Browser()
    first = b.login(code, temp)
    if first.get("outcome") != "PIN_CHANGE_REQUIRED" or "nys" in b.cookies:
        raise SystemExit(f"FAIL temporary PIN must be replaced before any work: {first}")
    assert b.login(code, temp, pin)["ok"]
    return b, code


def actor(rec):
    return sql(f"select actor_id from app.triage_record where encounter_id='{rec['encounter']['id']}' order by seq desc limit 1")


NOCARD = "/api/triage/record-no-card"

# ---- accounts and PINs ----
A, code_a = person("พยาบาล ทดสอบ เอ", "482913")
B, code_b = person("พยาบาล ทดสอบ บี", "739150")
SUP, code_s = person("หัวหน้า ทดสอบ", "605284", "--supervisor")
check("temporary PIN must be replaced before any work", True)
for weak in ("123456", "987654", "000000", "12345", "abc123", code_a):
    r = A.login(code_a, "482913", weak)
    check(f"weak PIN refused ({len(weak)} chars)", r.get("outcome") == "BAD_NEW_PIN", r)
check("Thai keyboard digits accepted", Browser().login(code_a.translate(str.maketrans("1234567890", "ๅ/-ภถุึคตจ")), "ภค/ต ๅ-".replace(" ", ""))["ok"])
stored = sql(f"select pin_hash from app.staff_account where staff_code='{code_a}'")
check("PIN and token stored only as hashes", "482913" not in stored and A.cookies["nys"] not in sql("select string_agg(token_hash,',') from app.staff_session"))
check("cookie hidden from scripts and other sites", "HttpOnly" in A.last_cookie and "SameSite=Strict" in A.last_cookie)
check("same staff code cannot be added twice", cli("add", code_a, "ซ้ำ ซ้ำ")[0] == 1)

# ---- the actor is the person logged in ----
r1 = A.write(NOCARD, {"esi": 2})[1]
r2 = B.write(NOCARD, {"esi": 3})[1]
check("each record carries the person who saved it", actor(r1) == A.id and actor(r2) == B.id)
r3 = A.write(NOCARD, {"esi": 3, "actor_id": B.id, "staff": {"id": B.id}, "recorded_by": B.id})[1]
check("actor in the request body is ignored", actor(r3) == A.id)
key = "t-" + uuid.uuid4().hex
code, r = B.write(NOCARD, {"esi": 1, "idempotency_key": key, "staff_id": A.id})
check("a request pressed by A is not saved as B", code == 409 and r["outcome"] == "STAFF_CHANGED", r)
code, r = B.write(NOCARD, {"esi": 1, "idempotency_key": key, "staff_id": None})
check("a request that does not say who pressed is refused", code == 409, r)
check("neither attempt wrote anything", sql(f"select count(*) from app.registration_idempotency where idempotency_key='{key}'") == "0")
hist = A.req("/api/triage/case?id=" + r1["encounter"]["id"])[1]["encounter"]["history"]
check("history shows the recorder", hist[0]["recorded_by"] == "พยาบาล ทดสอบ เอ", hist)
recent = A.req("/api/triage/recent")[1]["recent"]
check("recent list shows the recorder", {x["recorded_by"] for x in recent} >= {"พยาบาล ทดสอบ เอ", "พยาบาล ทดสอบ บี"})

with ThreadPoolExecutor(12) as ex:
    jobs = [(who, ex.submit(who.write, NOCARD, {"esi": 4})) for who in [A, B] * 20]
    wrong = [1 for who, j in jobs if actor(j.result()[1]) != who.id]
check("40 saves from two people at once keep the right names", not wrong, len(wrong))

# Every ER write, not only the first screen.
uid = "F" + uuid.uuid4().hex[:7].upper()
reg = A.write("/api/cards/register", {"uid": uid, "label": "ST-" + uid})[1]
check("card registration carries the person", reg["ok"] and sql(f"select actor_id from app.nfc_card_event order by created_at desc limit 1") == A.id, reg)
link = B.write("/api/triage/link-card", {"encounter_id": r1["encounter"]["id"], "card_uid": uid, "confirmed": True})[1]
case = A.req("/api/triage/case?id=" + r1["encounter"]["id"])[1]
re2 = B.write("/api/triage/record-case", {"encounter_id": r1["encounter"]["id"], "esi": 3, "confirmed": True, "expected_acuity": "ESI-2", "reason": "ทดสอบ"})[1]
check("re-triage by another person keeps both names", link["ok"] and re2["ok"] and actor(re2) == B.id
      and [h["recorded_by"] for h in re2["encounter"]["history"]][-1] == "พยาบาล ทดสอบ เอ", re2)
out = A.write("/api/triage/depart-case", {"encounter_id": r1["encounter"]["id"], "disposition": "discharge", "expected_card_id": case["card_id"], "card_result": "returned"})[1]
check("discharge carries the person", out["ok"] and sql(f"select actor_id from app.encounter_event where encounter_id='{r1['encounter']['id']}' order by created_at desc limit 1") == A.id, out)

# ---- no valid login, no write ----
paths = ["record", "record-no-card", "record-case", "link-card", "switch-card", "depart", "depart-case", "undo-depart", "undo-depart-case", "bind", "duplicate", "undo-duplicate"]
before = sql("select count(*) from app.encounter_event")
nobody = Browser()
for path in ["/api/triage/" + p for p in paths] + ["/api/cards/register", "/api/cards/toggle", "/api/cards/rename", "/api/staff/admin/list", "/api/staff/admin/add"]:
    code, r = nobody.write(path, {"esi": 2, "staff_id": A.id})
    if code != 401 or nobody.headers.get("X-Staff-Required") != "1":
        raise SystemExit(f"FAIL {path} open without login: {code} {r}")
check("17 write paths refuse a browser with only the ER code", sql("select count(*) from app.encounter_event") == before)
check("refused write is logged", sql(f"select count(*) from app.staff_audit where event='write_denied' and workstation_id='{WS}'") >= "1")
forged = Browser(); forged.cookies["nys"] = "x" * 43; forged.id = A.id
check("made-up token refused", forged.write(NOCARD, {"esi": 2})[0] == 401)
check("no point code: refused before the person is checked", Browser(None).req("/api/staff/login", {"code": code_a, "pin": "482913"})[0] == 401)
reg_desk = Browser("33334444")
for who, desk in (("ER", nobody), ("registration", reg_desk)):
    code, found = desk.req("/api/lookup", {"hn": "999999999999"})
    check(f"{who} point code searches HN without a person", code == 200 and found["ok"] and found["count"] == 0, (code, found))
check("no point code: no HN search", Browser(None).req("/api/lookup", {"hn": "999999999999"})[0] == 401)
for path in ("/api/bind", "/api/correct"):
    check(f"ER point code is still refused at {path}", nobody.req(path, {})[1].get("error") == "wrong_point")
check("registration desk cannot use the ER login", reg_desk.req("/api/staff/login", {"code": code_a, "pin": "482913"})[0] == 403)
check("registration desk still works on its point code", reg_desk.req("/api/staff/me")[1]["required"] is False
      and reg_desk.req("/api/cards/register", {"uid": "E" + uuid.uuid4().hex[:7].upper(), "label": "RG-" + uuid.uuid4().hex[:6]})[1]["ok"])

if SHIFT:
    A.login(code_a, "482913")
    session = f"where token_hash = encode(sha256('{A.cookies['nys']}'), 'hex')"
    me = A.req("/api/staff/me")[1]["staff"]
    ends = sql(f"select to_char(expires_at at time zone 'Asia/Bangkok', 'HH24:MI') || '|' || (expires_at - clock_timestamp() between interval '89 minutes' and interval '9 hours 31 minutes') from app.staff_session {session}")
    check("login lasts to the end of a shift plus 30 minutes", ends in ("08:30|true", "16:30|true", "00:30|true"), ends)
    check("the screen is told when it ends", str(me["until"]) == sql(f"select extract(epoch from expires_at)::bigint from app.staff_session {session}"), me)
    sql(f"update app.staff_session set created_at = now() - interval '9 hours', last_seen_at = now() - interval '9 hours' {session}")
    check("a pause does not end a shift login", A.write(NOCARD, {"esi": 2})[1].get("ok") is True)
    sql(f"update app.staff_session set expires_at = expires_at - interval '16 hours' {session}")
    check("the end of the shift ends the login even when in use", A.write(NOCARD, {"esi": 2})[0] == 401 and A.req("/api/staff/me")[1]["staff"] is None)
    A.login(code_a, "482913")
    sql(f"update app.staff_session set expires_at = now() + interval '3 hours 7 seconds' where staff_id='{A.id}' and revoked_at is null")
    check("a login from before shift mode does not come back", A.write(NOCARD, {"esi": 2})[0] == 401)
    sql(f"update app.staff_session set created_at = now() - interval '9 minutes' where staff_id='{SUP.id}'")
    check("accounts can be managed right after the PIN", SUP.write("/api/staff/admin/list", {})[1]["ok"])
    sql(f"update app.staff_session set created_at = now() - interval '11 minutes' where staff_id='{SUP.id}'")
    denied = "select count(*) from app.staff_audit where event='write_denied'"
    n = sql(denied)
    check("managing accounts later in the shift asks for the PIN again", all(SUP.write("/api/staff/admin/" + p, {"code": code_b, "active": False, "name": "x", "supervisor": True})[0] == 401 for p in ("list", "add", "reset", "active"))
          and sql(f"select active from app.staff_account where staff_code='{code_b}'") == "t" and sql(denied) == n)
    check("the supervisor can still record patients", SUP.write(NOCARD, {"esi": 4})[1]["ok"])
    check("the PIN opens account administration again", SUP.login(code_s, "605284")["ok"] and SUP.write("/api/staff/admin/list", {})[1]["ok"])
else:
    check("no end time is shown outside shift mode", "until" not in A.req("/api/staff/me")[1]["staff"])
    A2 = Browser(); A2.login(code_a, "482913")
    sql(f"update app.staff_session set last_seen_at = now() - interval '11 minutes' where workstation_id='{WS}' and staff_id='{A.id}'")
    check("idle for longer than the limit: must log in again", A.write(NOCARD, {"esi": 2})[0] == 401 and A.req("/api/staff/me")[1]["staff"] is None)
    A.login(code_a, "482913")
    sql(f"update app.staff_session set last_seen_at = now() - interval '9 minutes' where staff_id='{A.id}'")
    A.req("/api/staff/me"); A.req("/api/triage/recent")
    aged = sql(f"select max(last_seen_at) < now() - interval '8 minutes' from app.staff_session where staff_id='{A.id}'")
    check("background refresh does not keep a login alive", aged == "t", aged)
    check("use keeps it alive", A.req("/api/staff/touch", {})[1]["ok"] and sql(f"select max(last_seen_at) > now() - interval '1 minute' from app.staff_session where staff_id='{A.id}'") == "t")
    sql(f"update app.staff_session set expires_at = now() where staff_id='{A.id}'")
    check("12-hour limit ends the login even when in use", A.write(NOCARD, {"esi": 2})[0] == 401)
A.login(code_a, "482913")
old = dict(A.cookies)
A.req("/api/staff/logout", {}); A.cookies = old
check("a copied cookie is dead after logout", A.write(NOCARD, {"esi": 2})[0] == 401)
A.cookies.pop("nys"); A.login(code_a, "482913"); old = dict(A.cookies)
A.login(code_b, "739150"); swapped = A.id; A.cookies, now_b = old, dict(A.cookies)
A.id = sql(f"select staff_id from app.staff_account where staff_code='{code_a}'")
check("logging in as someone else ends the first login on that browser", swapped == B.id and A.write(NOCARD, {"esi": 2})[0] == 401)
A.login(code_a, "482913"); old = dict(A.cookies); A.raw("/logout"); A.cookies = old
check("leaving the point also ends the person's login", A.write(NOCARD, {"esi": 2})[0] == 401)

# ---- guessing ----
g = Browser()
for _ in range(5):
    g.login(code_b, "111222")
check("locked after 5 wrong PINs, even with the right one", g.login(code_b, "739150").get("outcome") == "LOCKED")
check("someone already working is not thrown out by the lock", B.write(NOCARD, {"esi": 5})[1]["ok"])
check("other people on the same machine are not locked", g.login(code_a, "482913")["ok"])
sql(f"update app.staff_account set locked_until = now() - interval '1 second' where staff_code='{code_b}'")
check("works again after the pause", g.login(code_b, "739150")["ok"])
with ThreadPoolExecutor(20) as ex:
    res = list(ex.map(lambda i: Browser().login(code_b, f"5555{i:02d}")["outcome"], range(20)))
check("20 parallel guesses: at most 5 are tried", res.count("BAD_LOGIN") <= 5 and res.count("LOCKED") >= 15, res)
check("unknown code and wrong PIN look the same", Browser().login("9999999", "482913")["message"] == Browser().login(code_a, "111222")["message"])
sql(f"update app.staff_account set locked_until = null, failed = 0")

# ---- supervisor ----
check("a nurse cannot manage accounts", A.login(code_a, "482913")["ok"] and A.write("/api/staff/admin/list", {})[0] == 403 and A.write("/api/staff/admin/add", {"code": "77", "name": "แอบเพิ่ม", "supervisor": True})[0] == 403)
new_code = RUN + "99"
added = SUP.write("/api/staff/admin/add", {"code": new_code, "name": "คนใหม่ <b>ทดสอบ"})[1]
C = Browser()
check("supervisor adds a person", added["ok"] and C.login(new_code, added["temp_pin"], "918273")["ok"], added)
check("supervisor cannot reset or close their own account", not SUP.write("/api/staff/admin/reset", {"code": code_s})[1]["ok"] and not SUP.write("/api/staff/admin/active", {"code": code_s, "active": False})[1]["ok"])
reset = SUP.write("/api/staff/admin/reset", {"code": new_code})[1]
check("PIN reset ends the login and the old PIN", C.write(NOCARD, {"esi": 3})[0] == 401 and C.login(new_code, "918273")["outcome"] == "BAD_LOGIN")
typed_pins += [added["temp_pin"], reset["temp_pin"]]
C.login(new_code, reset["temp_pin"], "564738")
saved = C.write(NOCARD, {"esi": 3})[1]
SUP.write("/api/staff/admin/active", {"code": new_code, "active": False})
check("closing an account cuts the person off at once", C.write(NOCARD, {"esi": 3})[0] == 401 and C.login(new_code, "564738")["outcome"] == "BAD_LOGIN")
hist = SUP.req("/api/triage/case?id=" + saved["encounter"]["id"])[1]["encounter"]["history"]
check("their earlier records keep the name", hist[0]["recorded_by"] == "คนใหม่ <b>ทดสอบ")
listing = SUP.write("/api/staff/admin/list", {})[1]
check("account list never contains PIN data", listing["ok"] and "$" not in json.dumps(listing) and "pin_hash" not in json.dumps(listing))
check("login history says who reset whom", any(x["event"] == "pin_reset" and x["name"] == "คนใหม่ <b>ทดสอบ" and x["by"] == "หัวหน้า ทดสอบ" for x in listing["audit"]))
check("login history cannot be changed", "append-only" in sql("update app.staff_audit set event='x'") and "append-only" in sql("delete from app.staff_audit") and "append-only" in sql("truncate app.staff_audit"))
purge = sql("select app_private.purge_expired(90)")
check("90-day patient purge still runs", '"ok": true' in purge, purge)

# ---- duplicate cases: head nurse only ----
twin_a, twin_b = (A.write(NOCARD, {"esi": 5})[1]["encounter"] for _ in "ab")
cut = {"encounter_id": twin_a["id"], "duplicate_of": twin_b["id"], "expected_revision": twin_a["revision"], "confirmed": True}
still_open = f"select status from app.encounter where id='{twin_a['id']}'"
code, r = A.write("/api/triage/duplicate", cut)
check("a nurse cannot cut a duplicate case", code == 403 and r["outcome"] == "NOT_SUPERVISOR" and sql(still_open) == "open", r)
if SHIFT:
    sql(f"update app.staff_session set created_at = now() - interval '11 minutes' where staff_id in ('{SUP.id}','{A.id}')")
    code, r = SUP.write("/api/triage/duplicate", cut)
    check("cutting a case later in the shift asks for the PIN again", code == 401 and SUP.headers.get("X-Staff-Required") == "1" and sql(still_open) == "open", r)
    code, r = A.write("/api/triage/duplicate", cut)
    check("a nurse is told it needs the head nurse, not a PIN", code == 403 and r["outcome"] == "NOT_SUPERVISOR", r)
    SUP.login(code_s, "605284"); A.login(code_a, "482913")
check("the head nurse can cut it and put it back", SUP.write("/api/triage/duplicate", cut)[1].get("outcome") == "DUPLICATE_MARKED"
      and A.write("/api/triage/undo-duplicate", {"encounter_id": twin_a["id"]})[0] == 403 and sql(still_open) == "closed"
      and SUP.write("/api/triage/undo-duplicate", {"encounter_id": twin_a["id"]})[1].get("outcome") == "DUPLICATE_UNDONE")

logs = subprocess.run(["docker", "logs", APP], capture_output=True, text=True)
text = logs.stdout + logs.stderr + sql("select string_agg(row_to_json(a)::text, ' ') from app.staff_audit a")
# A random id or the microseconds of a timestamp can equal a made-up PIN by chance; neither can carry a typed one
text = re.sub(r"\b[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\b|(?<=\d\d:\d\d:\d\d)\.\d{1,6}", "", text)
leaks = [p for p in set(typed_pins) if len(p) >= 6 and p not in (code_a,) and re.search(rf"(?<!\d){re.escape(p)}(?!\d)", text)]
check("no PIN or token in the logs or login history", not leaks and SUP.cookies["nys"] not in text, len(leaks))

print(f"\n{passed}/{passed} staff login checks passed")
