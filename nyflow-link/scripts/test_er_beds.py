"""Bed buttons of the ER triage page, server side. Run ONLY against a throwaway instance with synthetic data.

usage: python3 scripts/test_er_beds.py http://127.0.0.1:18787 <db-container> <app-container>
The instance needs LINK_ER_BEDS with at least two made-up names.
"""
import json
import subprocess
import sys
import urllib.error
import urllib.request
import uuid

BASE, DB, APP = sys.argv[1].rstrip("/"), *sys.argv[2:4]
NAME, HN = "นายสมมติ ทดสอบเตียง", "000012399"  # made up
passed = 0


def check(name, cond, info=""):
    global passed
    if not cond:
        raise SystemExit(f"FAIL {name}: {info}")
    passed += 1
    print("PASS", name)


def req(path, payload=None):
    r = urllib.request.Request(BASE + path, data=None if payload is None else json.dumps(payload).encode(), headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(r, timeout=10) as resp:
            return json.loads(resp.read())
    except urllib.error.HTTPError as e:
        return json.loads(e.read())


def sql(q):
    p = subprocess.run(["docker", "exec", "-i", DB, "psql", "-U", "nyflow", "-d", "nyflow", "-qAt", "-v", "ON_ERROR_STOP=1"], input=q, capture_output=True, text=True)
    if p.returncode:
        raise SystemExit("SQL failed: " + p.stderr[:300])
    return p.stdout.strip()


def save(bed=None, esi=1, key=None):
    return req("/api/triage/record-no-card", {"workstation_id": "WS-BED-TEST", "esi": esi, "idempotency_key": key or uuid.uuid4().hex,
                                              **({} if bed is None else {"bed_label": bed})})


def stored(r):
    return sql(f"select coalesce(bed_label, '-') from app.encounter where id='{r['encounter_id']}'")


beds = req("/api/health")["er_beds"]
check("the page gets the list", len(beds) >= 2, beds)

r = save(beds[0])
check("listed bed is kept", r["ok"] and stored(r) == beds[0] and "bed_ignored" not in r, r)
case = next(x for x in req("/api/triage/open-cases")["cases"] if x["encounter_id"] == r["encounter_id"])
check("and shown in the ER list", case["bed_label"] == beds[0], case)
r = save(f"  {beds[1]} ", 3)
check("spaces around it do not matter", r["ok"] and stored(r) == beds[1], r)
r = save()
check("no bed: saved, nothing to tell", r["ok"] and stored(r) == "-" and "bed_ignored" not in r, r)
check("empty bed: the same", (r := save(""))["ok"] and stored(r) == "-" and "bed_ignored" not in r, r)

for what, bed in (("a name", NAME), ("an HN", HN), ("a listed bed with a name behind it", f"{beds[0]} {NAME}"), ("longer than the column", NAME * 5),
                  ("a list", [beds[0], NAME]), ("a number", 12399)):
    r = save(bed)
    check(f"{what}: ESI 1 is still saved, the text is not", r["ok"] and r["outcome"] == "RECORDED_NO_CARD" and stored(r) == "-" and r.get("bed_ignored") is True, r)
dump = subprocess.run(["docker", "exec", DB, "pg_dump", "-U", "nyflow", "-d", "nyflow", "--data-only"], capture_output=True, text=True)
check("the database can be read", dump.returncode == 0 and beds[0] in dump.stdout, dump.stderr[:200])
check("no table holds the text", NAME not in dump.stdout and HN not in dump.stdout)
logs = subprocess.run(["docker", "logs", APP], capture_output=True, text=True)
check("no log line holds the text", NAME not in logs.stdout + logs.stderr and HN not in logs.stdout + logs.stderr)

# The nurse presses "try again": the same request, the same key
key = uuid.uuid4().hex
a, b = save(NAME, 2, key), save(NAME, 2, key)
check("sent twice: one patient, the same answer", a["encounter_id"] == b["encounter_id"] and b.get("replayed") and b.get("bed_ignored") is True, b)

# Saved with a typed bed by the version before, no answer reached the screen, then the server was updated and the nurse tries again
key, before = uuid.uuid4().hex, int(sql("select count(*) from app.encounter"))
sql(f"select app.triage_record_without_card('WS-BED-TEST', 2, 'ข้างประตู', null, '{key}')")
r = save("ข้างประตู", 2, key)
check("retry across the update: no second patient", not r["ok"] and r["outcome"] == "DUPLICATE_REQUEST" and int(sql("select count(*) from app.encounter")) == before + 1, r)

# A mistake in the list (a second server in the same container): the beds go away, the ER page does not
BAD = f"{beds[0]},{HN}"
p = subprocess.run(["docker", "exec", "-e", f"LINK_ER_BEDS={BAD}", APP, "python", "server.py", "--check-config"], capture_output=True, text=True)
check("wrong list: the check before an update says so, without the number", p.returncode == 2 and "LINK_ER_BEDS" in p.stderr and HN not in p.stdout + p.stderr, p)
code = f"""import json, subprocess, sys, time, urllib.request
s = subprocess.Popen([sys.executable, '-u', 'server.py'], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
def ask(path, body=None):
    return json.loads(urllib.request.urlopen(urllib.request.Request('http://127.0.0.1:8792' + path, data=body and json.dumps(body).encode()), timeout=5).read())
try:
    for _ in range(50):
        try: health = ask('/api/health'); break
        except OSError: time.sleep(0.1)
    saved = ask('/api/triage/record-no-card', dict(workstation_id='WS-BED-TEST', esi=1, idempotency_key='{uuid.uuid4().hex}'))
finally:
    s.terminate()
print(json.dumps([health['ok'], health['er_beds'], saved['ok'], s.stdout.read()]))"""
p = subprocess.run(["docker", "exec", "-e", f"LINK_ER_BEDS={BAD}", "-e", "PORT=8792", APP, "python", "-c", code], capture_output=True, text=True)
check("the second server answers", p.returncode == 0, p.stderr[-400:])
up, shown, saved, log = json.loads(p.stdout)
check("wrong list: no bed buttons, ESI 1 is still saved, the log says why without the number", up and shown == [] and saved and "LINK_ER_BEDS" in log and HN not in log, p.stdout)

print(f"\nALL {passed} CHECKS PASSED")
