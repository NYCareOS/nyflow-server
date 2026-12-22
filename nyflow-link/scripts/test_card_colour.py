"""Card colour (ESI level of the card) test. Throwaway instance and synthetic data only.

usage: python3 scripts/test_card_colour.py http://127.0.0.1:18787 <db-container>
"""
import json
import subprocess
import sys
import urllib.error
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor

BASE, DB = sys.argv[1].rstrip("/"), sys.argv[2]
WS = "WS-COLOUR-TEST"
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
        with urllib.request.urlopen(r, timeout=15) as resp:
            return json.loads(resp.read())
    except urllib.error.HTTPError as e:
        return {**json.loads(e.read()), "http": e.code}


def sql(q):
    p = subprocess.run(["docker", "exec", DB, "sh", "-c", 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qAt -v ON_ERROR_STOP=1 -c "$1"', "_", q], capture_output=True, text=True)
    return (p.stdout + p.stderr).strip()


def card(level=None):
    uid = uuid.uuid4().hex[:8].upper()
    r = req("/api/cards/register", {"uid": uid, "prefix": f"ESI{level}-" if level else "N-", "level": level})
    if not r["ok"]:
        raise SystemExit(r)
    return uid, r["card"]


def tap(uid):
    return req("/api/demo/tap", {"workstation_id": WS, "card_uid": uid, "view": "triage"})


def post(path, **body):
    return req("/api/triage/" + path, {"workstation_id": WS, "idempotency_key": uuid.uuid4().hex, **body})


def record(uid, esi, seen=None, **kw):
    e = (seen or tap(uid)).get("encounter") or {}
    return post("record", card_uid=uid, esi=esi, expected_encounter_id=e.get("id"), expected_acuity=e.get("current_acuity"), **kw)


def counts():
    return sql("select (select count(*) from app.encounter), (select count(*) from app.triage_record), (select count(*) from app.nfc_assignment), (select count(*) from app.encounter_event)")


# registration
uid, c = card(1)
check("register with colour", c["card_level"] == 1 and c["label"].startswith("ESI1-"), c)
check("tap shows the colour", tap(uid)["card_level"] == 1)
listed = next(x for x in req("/api/cards?search=" + uid)["cards"] if x["uid"] == uid)
check("card list shows the colour", listed["card_level"] == 1, listed)
for bad in (0, 6, "1", True, 1.5):
    r = req("/api/cards/register", {"uid": uuid.uuid4().hex[:8], "level": bad})
    check(f"bad colour refused: {bad!r}", r.get("http") == 400, r)
check("bad ack refused", record(uid, 1, card_level_ack=9).get("http") == 400)
n_uid, n = card()
check("no colour by default", n["card_level"] is None)
r = req("/api/cards/level", {"card_id": n["id"], "level": 4})
check("set colour later", r["ok"] and r["card"]["card_level"] == 4, r)
req("/api/cards/level", {"card_id": n["id"], "level": 4})
check("colour change logged once", sql(f"select count(*) from app.nfc_card_event where card_id='{n['id']}' and event_type='card_level_set'") == "1")
check("clear colour", req("/api/cards/level", {"card_id": n["id"], "level": None})["card"]["card_level"] is None)
check("level field required", req("/api/cards/level", {"card_id": n["id"]}).get("http") == 400)
check("unknown card", req("/api/cards/level", {"card_id": str(uuid.uuid4()), "level": 1})["outcome"] == "NOT_FOUND")

# neutral card and matching card behave as before
for level, esi in ((None, 3), (1, 1), (2, 2), (3, 3), (4, 4), (5, 5)):
    u, _ = card(level)
    r = record(u, esi)
    check(f"card {level} with ESI {esi} saves without a question", r["ok"] and r["outcome"] == "RECORDED", r)
    check(f"card {level}: no mismatch event", sql(f"select count(*) from app.encounter_event where encounter_id='{r['encounter_id']}' and event_type='card_colour_mismatch'") == "0")

# every mismatch pair: refused, nothing saved
for level in range(1, 6):
    u, _ = card(level)
    for esi in range(1, 6):
        if esi != level:
            before = counts()
            r = record(u, esi)
            check(f"card {level} with ESI {esi} asks and saves nothing", r["outcome"] == "CONFIRM_REQUIRED" and r["confirm"] == ["colour"] and r["card_level"] == level and counts() == before, r)
red, _ = card(1)
check("plain confirm is not a colour confirm", record(red, 3, confirmed=True)["outcome"] == "CONFIRM_REQUIRED")
check("ack of another colour refused", record(red, 3, card_level_ack=2)["outcome"] == "CONFIRM_REQUIRED")

# same key: refused first, then confirmed, then replayed
key, seen = uuid.uuid4().hex, tap(red)
check("first try asks", record(red, 3, seen, idempotency_key=key)["outcome"] == "CONFIRM_REQUIRED")
r = record(red, 3, seen, idempotency_key=key, card_level_ack=1)
check("confirmed saves", r["ok"] and r["esi"] == 3, r)
again = record(red, 3, seen, idempotency_key=key, card_level_ack=1)
check("retry returns the same record", again["ok"] and again["encounter_id"] == r["encounter_id"], again)
enc = r["encounter_id"]
check("one record, one event", sql(f"select (select count(*) from app.triage_record where encounter_id='{enc}'), (select count(*) from app.encounter_event where encounter_id='{enc}' and event_type='card_colour_mismatch')") == "1|1")
check("event keeps both values", sql(f"select old_value, new_value from app.encounter_event where encounter_id='{enc}' and event_type='card_colour_mismatch'") == "ESI-1|ESI-3")
check("ESI not changed to fit the card", tap(red)["encounter"]["current_acuity"] == "ESI-3")
row = next(x for x in req("/api/triage/open-cases")["cases"] if x["encounter_id"] == enc)
check("open list carries the colour", row["card_level"] == 1 and row["esi"] == 3, row)

# retriage by tap and from the list
check("retriage still needs its own confirm", record(red, 4, card_level_ack=1)["outcome"] == "CONFIRM_REQUIRED")
check("retriage mismatch asks", record(red, 4, confirmed=True)["confirm"] == ["colour"])
check("retriage to the card's level saves", record(red, 1, confirmed=True)["ok"])
r = post("record-case", encounter_id=enc, esi=2, confirmed=True, expected_acuity="ESI-1")
check("list: mismatch asks", r["outcome"] == "CONFIRM_REQUIRED" and tap(red)["encounter"]["current_acuity"] == "ESI-1", r)
check("list: confirmed saves", post("record-case", encounter_id=enc, esi=2, confirmed=True, expected_acuity="ESI-1", card_level_ack=1)["ok"])

# switch
c = req("/api/triage/case?id=" + enc)
check("case carries the colour", c["card_level"] == 1, c)
green, orange = card(4)[0], card(2)[0]
sw = dict(encounter_id=enc, expected_card_id=c["card_id"], reason="lost", confirmed=True)
r = post("switch-card", card_uid=green, **sw)
check("switch to a wrong colour asks, old card stays", r["outcome"] == "CONFIRM_REQUIRED" and r["card_level"] == 4 and tap(red)["encounter"]["id"] == enc and tap(green)["encounter"] is None, r)
check("switch to the right colour", post("switch-card", card_uid=orange, **sw)["ok"] and tap(orange)["encounter"]["id"] == enc)

# link and merge
nc = post("record-no-card", esi=3)["encounter_id"]
yellow = card(3)[0]
r = post("link-card", encounter_id=nc, card_uid=green, expected_encounter_id=None)
check("link wrong colour asks, nothing linked", r["outcome"] == "CONFIRM_REQUIRED" and r["confirm"] == ["colour"] and r["case_esi"] == 3 and tap(green)["encounter"] is None, r)
check("link right colour", post("link-card", encounter_id=nc, card_uid=yellow, expected_encounter_id=None)["ok"])
nc = post("record-no-card", esi=3)["encounter_id"]
r = post("link-card", encounter_id=nc, card_uid=green, expected_encounter_id=None, card_level_ack=4)
check("link wrong colour confirmed", r["ok"] and tap(green)["encounter"]["current_acuity"] == "ESI-3", r)
door = card(5)[0]
sql(f"select app.registration_open_temporary_visit('{door}','er')")
nc = post("record-no-card", esi=3)["encounter_id"]
lk = dict(encounter_id=nc, card_uid=door, expected_encounter_id=tap(door)["encounter"]["id"])
check("merge asks for the merge first", post("link-card", **lk)["confirm"] == ["merge"])
r = post("link-card", confirmed=True, **lk)
check("merge then asks for the colour", r["confirm"] == ["colour"] and tap(door)["encounter"]["current_acuity"] is None, r)
check("merge with both", post("link-card", confirmed=True, card_level_ack=5, **lk)["ok"] and tap(door)["encounter"]["current_acuity"] == "ESI-3")

# two screens at once: one patient only
for _ in range(5):
    u = card(1)[0]
    seen = tap(u)
    with ThreadPoolExecutor(6) as pool:
        rs = list(pool.map(lambda i: record(u, 3 if i % 2 else 1, seen, card_level_ack=1 if i % 3 else None), range(6)))
    check("race: one winner", sum(x["ok"] for x in rs) == 1, [x["outcome"] for x in rs])

# colour changed at the register while the warning is on the screen
u, c = card(1)
seen = tap(u)
req("/api/cards/level", {"card_id": c["id"], "level": 2})
r = record(u, 3, seen, card_level_ack=1)
check("ack of an old colour is not accepted", r["outcome"] == "CONFIRM_REQUIRED" and r["card_level"] == 2, r)
print(f"\n{passed} passed")
