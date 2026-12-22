"""Crash, network loss and many screens at once. Throwaway instance and synthetic data only.

usage: python3 scripts/test_faults.py http://127.0.0.1:18788 <db-container> <app-container> <docker-network>
Containers are killed with SIGKILL. That is a process crash, not a mains power cut: disk loss needs a test on the real machine.
"""
import json
import statistics
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor

BASE, DB, APP, NET = sys.argv[1].rstrip("/"), *sys.argv[2:5]
passed = 0


def check(name, cond, info=""):
    global passed
    if not cond:
        raise SystemExit(f"FAIL {name}: {info}")
    passed += 1
    print("PASS", name, info if cond and info else "", flush=True)


def docker(*a, **kw):
    return subprocess.run(["docker", *a], capture_output=True, text=True, **kw)


def sql(q):
    p = docker("exec", DB, "psql", "-U", "nyflow", "-d", "nyflow", "-qAt", "-v", "ON_ERROR_STOP=1", "-c", q)
    if p.returncode:
        raise RuntimeError(p.stderr)
    return p.stdout.strip()


def req(path, body=None, timeout=8):
    r = urllib.request.Request(BASE + path, data=None if body is None else json.dumps(body).encode(), headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(r, timeout=timeout) as resp:
            return json.loads(resp.read())
    except urllib.error.HTTPError as e:
        return json.loads(e.read())
    except Exception:
        return {"ok": False, "outcome": "NETWORK"}  # the page shows "ยังไม่ยืนยันการบันทึก" here


def ready():
    for _ in range(120):
        if req("/api/health", timeout=2).get("ok"):
            return
        time.sleep(0.25)
    raise SystemExit("stack did not come back")


def cards(n):
    uids = [uuid.uuid4().hex[:8].upper() for _ in range(n)]
    sql("insert into app.nfc_card(uid,label) values " + ",".join(f"('{u}','F-{u}')" for u in uids))
    return uids


def body(uid, esi, **kw):
    return {"workstation_id": "WS-FAULT", "card_uid": uid, "esi": esi, "idempotency_key": uuid.uuid4().hex, **kw}


def stored(uids):
    names = ",".join(f"'{u}'" for u in uids)
    rows = sql("select coalesce(c.uid,e.bed_label)||' '||t.esi from app.triage_record t join app.encounter e on e.id=t.encounter_id "
               f"left join app.nfc_card c on c.id=t.card_id where c.uid in ({names}) or (t.card_id is null and e.bed_label in ({names}))")
    return sorted(rows.split("\n")) if rows else []


def stream(uids, stop=None, workers=8):
    """Each item: send until confirmed, always with the same key, as the retry button does."""
    sent, acked, first_ok = {}, {}, []

    def one(i_uid):
        i, uid = i_uid
        esi, b, path = 1 + i % 5, body(uid, 1 + i % 5), "/api/triage/record"
        if i % 4 == 3:  # patient without a card, found again by the bed text
            path, b = "/api/triage/record-no-card", {"workstation_id": "WS-FAULT", "esi": esi, "bed_label": uid, "idempotency_key": b["idempotency_key"]}
        sent[uid] = esi
        t0 = time.monotonic()
        for attempt in range(60):
            r = req(path, b, timeout=3)
            if r.get("ok"):
                acked[uid] = r["triage_id"]
                first_ok.append(attempt or time.monotonic() - t0 > 1)  # failed at least once, or was held up by the fault
                return
            time.sleep(0.4)

    with ThreadPoolExecutor(workers) as ex:
        list(ex.map(one, enumerate(uids)))
    return sent, acked, first_ok


# 1. app killed while the request is inside the database
u, = cards(1)
lock = subprocess.Popen(["docker", "exec", "-i", DB, "psql", "-U", "nyflow", "-d", "nyflow", "-qAt"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
lock.stdin.write(f"begin; select 1 from app.nfc_card where uid='{u}' for update;\n"); lock.stdin.flush(); lock.stdout.readline()
b, got = body(u, 2), []
t = threading.Thread(target=lambda: got.append(req("/api/triage/record", b)))
t.start(); time.sleep(0.6)
docker("kill", "-s", "KILL", APP); t.join()
lock.stdin.write("commit;\n"); lock.stdin.close(); lock.wait()
check("app killed mid-save: screen is not told it was saved", got[0]["outcome"] == "NETWORK")
docker("start", APP); ready()
r = req("/api/triage/record", b)
check("same request again after restart: one record", r["ok"] and stored([u]) == [f"{u} 2"], f"replayed={bool(r.get('replayed'))}")

# 2-4. crash or cut during a stream of saves
def crash(name, cut, heal, n=160):
    uids = cards(n)
    out = {}
    w = threading.Thread(target=lambda: out.update(r=stream(uids)))
    w.start(); time.sleep(0.25); cut(); time.sleep(1.5); heal(); w.join()
    sent, acked, tries = out["r"]
    hit = sum(1 for x in tries if x)
    check(f"{name}: the fault really hit some saves", hit > 0, f"{hit}/{n}")
    check(f"{name}: nothing lost, doubled or on the wrong card", len(acked) == n and stored(uids) == sorted(f"{u} {e}" for u, e in sent.items()), f"{n} sent, {len(stored(uids))} stored")

crash("database killed", lambda: docker("kill", "-s", "KILL", DB), lambda: docker("start", DB))
ready()
crash("app killed", lambda: docker("kill", "-s", "KILL", APP), lambda: docker("start", APP))
ready()
crash("network cut between app and database", lambda: docker("network", "disconnect", "-f", NET, DB), lambda: docker("network", "connect", "--alias", DB, NET, DB), n=600)  # longer stream: the cut itself takes a while
ready()

# 5. acknowledged before the crash = still there after it
uids = cards(40)
_, acked, _ = stream(uids)
docker("kill", "-s", "KILL", DB); docker("start", DB); ready()
check("everything confirmed before a crash is there after it", len(stored(uids)) == 40 and len(acked) == 40)

# 6. twelve screens: own patients, shared patients and card switches together
SCREENS, EACH = 12, 25
own, shared, spare = cards(SCREENS * EACH), cards(10), cards(SCREENS * 3)
for s in shared:
    check_ok = req("/api/triage/record", body(s, 3)); assert check_ok["ok"], check_ok
lat, bad, wins = [], [], []

def screen(k):
    for i in range(EACH):
        uid = own[k * EACH + i]
        t0 = time.perf_counter(); r = req("/api/triage/record", body(uid, 1 + (k + i) % 5)); lat.append((time.perf_counter() - t0) * 1000)
        if not r.get("ok"): bad.append(r)
        s = shared[(k + i) % 10]
        c = req("/api/demo/tap", {"workstation_id": f"WS-F{k}", "card_uid": s, "view": "triage"})
        e = c.get("encounter")
        if e:
            r = req("/api/triage/record", body(s, 1 + i % 5, expected_encounter_id=e["id"], expected_acuity=e["current_acuity"], confirmed=True))
            if r.get("ok"): wins.append(e["id"])
            elif r["outcome"] != "STALE": bad.append(r)
        if i % 9 == 0 and e:
            seen = req("/api/triage/case?id=" + e["id"])
            r = req("/api/triage/switch-card", {"workstation_id": f"WS-F{k}", "encounter_id": e["id"], "card_uid": spare[k * 3 + i // 9], "expected_card_id": seen.get("card_id"),
                                                "reason": "swap", "confirmed": True, "idempotency_key": uuid.uuid4().hex})
            if r["outcome"] not in ("CARD_SWITCHED", "STALE"): bad.append(r)

t0 = time.perf_counter()
with ThreadPoolExecutor(SCREENS) as ex:
    list(ex.map(screen, range(SCREENS)))
check("12 screens at once: no error, no deadlock", not bad, bad[:2] or f"{time.perf_counter() - t0:.1f}s")
check("12 screens: every own patient has exactly the chosen ESI", stored(own) == sorted(f"{own[k * EACH + i]} {1 + (k + i) % 5}" for k in range(SCREENS) for i in range(EACH)))
check("12 screens: re-triage count matches what screens were told", int(sql("select count(*) from app.triage_record where encounter_id in ('" + "','".join(set(wins)) + "') and previous_acuity is not null")) == len(wins), len(wins))
check("current ESI equals the last history row everywhere", sql("select count(*) from app.encounter e join lateral (select esi from app.triage_record t where t.encounter_id=e.id order by seq desc limit 1) t on true where e.current_acuity is distinct from 'ESI-'||t.esi") == "0")
check("no patient has two cards, no card has two patients", sql("select (select count(*) from (select 1 from app.nfc_assignment where upper_inf(period) group by encounter_id having count(*)>1) a)+(select count(*) from (select 1 from app.nfc_assignment where upper_inf(period) group by card_id having count(*)>1) b)") == "0")
lat.sort()
p95 = lat[int(len(lat) * .95)]
check("save confirmation P95 under 2 s", p95 <= 2000, f"n={len(lat)} median={statistics.median(lat):.0f}ms P95={p95:.0f}ms max={lat[-1]:.0f}ms (this computer, not the ER network)")
print(f"\n{passed} checks passed")
