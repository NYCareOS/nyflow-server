"""ER weekly, monthly, quarterly and yearly report test. Run ONLY against a throwaway instance with synthetic data.
Two years of made-up cases go in; every expected number is worked out here from the cases, not from the database.

usage: python3 scripts/test_er_period.py http://127.0.0.1:<port> <db-container> [--keep]
--keep: stop before the retention part, to look at the page
"""
import json
import random
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid
from collections import Counter
from datetime import date, datetime, timedelta, timezone
from statistics import median

BASE, DB = sys.argv[1].rstrip("/"), sys.argv[2]
TZ = timezone(timedelta(hours=7))
passed = 0


def check(name, cond, info=""):
    global passed
    if not cond:
        raise SystemExit(f"FAIL {name}: {info}")
    passed += 1
    print("PASS", name)


def get(path):
    try:
        with urllib.request.urlopen(BASE + path, timeout=60) as r:
            raw = r.read().decode()
            return r.status, json.loads(raw) if "json" in r.headers["Content-Type"] else raw
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read())


def sql(q):
    p = subprocess.run(["docker", "exec", "-i", DB, "sh", "-c", 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qAt -v ON_ERROR_STOP=1'],
                       input=q, capture_output=True, text=True)
    if p.returncode:
        raise SystemExit(p.stderr)
    return p.stdout.strip()


if sql("select count(*) from app.encounter") != "0":
    raise SystemExit("needs an empty throwaway database")

rnd = random.Random(7)
now = datetime.now(TZ)
today = now.date()
DISP = ["discharge"] * 12 + ["admit"] * 4 + ["refer", "opd", "lwbs", "dead", "other"]
DELAY = ["wait_doctor", "wait_lab_xray", "wait_bed", "wait_refer", "forgot_depart"]
cases = []


def add(at, secs, merged=False, place="er"):
    closed = secs is not None
    cases.append({"at": at, "min": int(secs / 60 + .5) if closed else None, "esi": rnd.choice([1, 2, 3, 3, 3, 4, 4, 5, None]),
                  "disp": rnd.choice(DISP) if closed else None, "origin": rnd.choice(["walk_in", "walk_in", "opd", "other_unit", "other_hospital", None]),
                  "delay": rnd.choice(DELAY) if closed and secs >= 7200 else None, "secs": secs, "skip": merged or place != "er", "merged": merged, "place": place})


first = date(today.year - 2, 10, 1)
for n in range((today - first).days):
    d = first + timedelta(days=n)
    if n % 37 == 5:  # some days have no case
        continue
    midnight = datetime(d.year, d.month, d.day, tzinfo=TZ)
    for _ in range(rnd.randint(3, 14)):
        add(midnight + timedelta(seconds=rnd.randrange(86400)), rnd.choice([rnd.randrange(300, 7200), rnd.randrange(300, 30000)]))
    for h in (0, 8, 16):  # exactly at the start of a shift, and one second before
        if n % 30 == 0:
            add(midnight + timedelta(hours=h), 7200)
            add(midnight + timedelta(hours=h, seconds=-1) if n else midnight, 7199)
for hours in (1, 3):
    add(now - timedelta(days=1, hours=hours), None)
yesterday = datetime(today.year, today.month, today.day, tzinfo=TZ) - timedelta(hours=9)
add(yesterday, 600, place="opd")
add(yesterday, 600, merged=True)
WAITS = ["ok"] * 8 + ["before", "before", "opd", "opd", "unbound", "late", "no_esi"]
for c in cases:  # HiWin registration to the first ESI; the first ESI is recorded when the case opens, as in the app
    c["id"], c["way"] = uuid.UUID(int=rnd.getrandbits(128)), rnd.choice(WAITS)
    c["reg"] = c["at"] - timedelta(seconds={"ok": rnd.randrange(0, 2400), "before": -rnd.randrange(1, 9000), "late": 28831}.get(c["way"], 600))
    if c["merged"]:
        c["way"] = "unbound"
    c["wait"] = int((c["at"] - c["reg"]).total_seconds() / 60 + .5) if c["way"] == "ok" else 0 if c["way"] == "before" else None
q = lambda v: "null" if v is None else f"'{v}'"
rows = ",".join(f"({q(c['id'])},{q(c['at'].isoformat())},{q((c['at'] + timedelta(seconds=c['secs'])).isoformat() if c['secs'] is not None else None)},"
                f"'{'open' if c['secs'] is None else 'closed'}',{q('ESI-%d' % c['esi'] if c['esi'] else None)},{q(c['disp'])},{q(c['origin'])},{q(c['delay'])},"
                f"'{c['place']}',{'(select id from k)' if c['merged'] else 'null'},'HN-SECRET-9')" for c in cases)
sql(f"""with k as (insert into app.encounter (arrived_at, current_location, status, departed_at) values ('2019-01-01', 'opd', 'closed', '2019-01-01') returning id)
insert into app.encounter (id, arrived_at, departed_at, status, current_acuity, disposition, origin, delay_reason, current_location, merged_into, pending_hn)
select id::uuid, a::timestamptz, b::timestamptz, c::app.encounter_status, d, e, f, g, h::app.encounter_location, i, j from (values {rows}) v(id,a,b,c,d,e,f,g,h,i,j);""")
seen = [c for c in cases if c["way"] != "no_esi"]
bound = [c for c in cases if c["way"] != "unbound"]
sql(f"""insert into app.triage_record (encounter_id, esi, triaged_at, time_quality, method, workstation_id, actor_id)
select id::uuid, 3, at::timestamptz, 'observed', 'no_card', 'T', (select id from app.app_user limit 1)
  from (values {",".join(f"('{c['id']}','{c['at'].isoformat()}')" for c in seen)}) v(id, at);
insert into app.triage_record (encounter_id, esi, triaged_at, time_quality, method, workstation_id, actor_id)
select encounter_id, 2, triaged_at + interval '3 hours', 'observed', 'no_card', 'T', actor_id from app.triage_record where random() < .3;
insert into app.his_patient (hn) values ('HN-SECRET-9');
insert into app.patient (hn, display_name) values ('HN-SECRET-9', 'SECRET');
insert into app.his_visit (vn, hn, service_point, visit_type, registered_at)
select 'VN-SECRET-' || id, 'HN-SECRET-9', t, t, r::timestamptz from (values {",".join(f"('{c['id']}','{'OPD' if c['way'] == 'opd' else 'ER'}','{c['reg'].isoformat()}')" for c in bound)}) v(id, t, r);
update app.encounter set registration_status = 'bound', patient_id = (select id from app.patient), his_visit_number = 'VN-SECRET-' || id
 where exists (select 1 from app.his_visit v where v.vn = 'VN-SECRET-' || id);""")
print(len(cases), "synthetic cases from", first)


def shift_of(at):
    return ("night", "morning", "afternoon")[at.hour // 8]


def expected(lo, hi, shift="all"):
    c = [x for x in cases if not x["skip"] and lo <= x["at"].date() <= hi and shift in ("all", shift_of(x["at"]))]
    m = [x["min"] for x in c if x["min"] is not None]
    half_up = lambda v: int(v + .5)
    return {"total": len(c), "open": len(c) - len(m), "esi": dict(Counter(f"ESI-{x['esi']}" if x["esi"] else "unassigned" for x in c)),
            "disp": dict(Counter(x["disp"] for x in c if x["disp"])), "origin": dict(Counter(x["origin"] or "unspecified" for x in c)),
            "delay": dict(Counter(x["delay"] for x in c if x["delay"])),
            "los": (len(m), half_up(median(m)) if m else None, half_up(sum(m) / len(m)) if m else None, max(m, default=None), sum(v >= 120 for v in m))}


def expected_esi(lo, hi, shift="all"):
    out = []
    for k in (1, 2, 3, 4, 5, None):
        c = [x["min"] for x in cases if not x["skip"] and x["esi"] == k and lo <= x["at"].date() <= hi and shift in ("all", shift_of(x["at"]))]
        m = [v for v in c if v is not None]
        out.append((f"ESI-{k}" if k else "unassigned", len(c), len(m), int(median(m) + .5) if m else None, int(sum(m) / len(m) + .5) if m else None,
                    max(m, default=None), sum(v >= 120 for v in m)))
    return out


def actual_esi(r):
    return r["esi_los"] and [tuple(x[k] for k in ("key", "total", "completed_count", "median_min", "avg_min", "max_min", "over_2h_count")) for x in r["esi_los"]]


def expected_triage(lo, hi, shift="all"):
    out = []
    for k in (1, 2, 3, 4, 5, None, "all"):
        c = [x for x in cases if not x["skip"] and k in ("all", x["esi"]) and lo <= x["at"].date() <= hi and shift in ("all", shift_of(x["at"]))]
        m = [x["wait"] for x in c if x["wait"] is not None]
        ways = Counter(x["way"] for x in c)
        out.append(("all" if k == "all" else f"ESI-{k}" if k else "unassigned", len(c), len(m), int(median(m) + .5) if m else None, max(m, default=None),
                    sum(v <= 5 for v in m), sum(v <= 10 for v in m), ways["before"], ways["opd"], ways["unbound"] + ways["late"] + ways["no_esi"]))
    return out


def actual_triage(r):
    return r["esi_triage"] and [tuple(x[k] for k in ("key", "total", "measured", "median_min", "max_min", "le5", "le10", "before", "elsewhere", "no_time")) for x in r["esi_triage"]]


def actual(r):
    nz = lambda d: {k: v for k, v in d.items() if v}
    x = r["los"]
    return {"total": r["counts"]["total"], "open": r["counts"]["open"], "esi": nz(r["by_esi"]), "disp": nz(r["by_disposition"]),
            "origin": nz(r.get("by_origin", {})), "delay": {i["code"]: i["count"] for i in r["delay_reasons"]},
            "los": (x["completed_count"], x["median_min"], x["avg_min"], x["max_min"], x["over_2h_count"])}


D = date.fromisoformat
periods = [(k, d) for k in ("week", "month", "quarter", "fiscal", "year")
           for d in (today, today - timedelta(days=100), date(today.year, 1, 1), date(today.year - 1, 10, 1), date(today.year - 1, 9, 30))]
for kind, d in periods:
    t = time.time()
    code, r = get(f"/api/er/period?kind={kind}&date={d}")
    took = time.time() - t
    check(f"{kind} {d} answers", code == 200 and r["ok"], r)
    lo, hi = D(r["period"]["from"]), D(r["period"]["until"])
    check(f"{kind} {d} totals", actual(r) == expected(lo, hi), (actual(r), expected(lo, hi)))
    check(f"{kind} {d} time per ESI", actual_esi(r) == expected_esi(lo, hi), (actual_esi(r), expected_esi(lo, hi)))
    check(f"{kind} {d} triage time per ESI", actual_triage(r) == expected_triage(lo, hi), (actual_triage(r), expected_triage(lo, hi)))
    check(f"{kind} {d} shifts", all(actual(s) == expected(lo, hi, s["key"]) for s in r["by_shift"]))
    check(f"{kind} {d} parts", sum(b["counts"]["total"] for b in r["breakdown"]) == r["counts"]["total"] and all(
        b["counts"]["total"] == sum(not c["skip"] and c["at"].isoformat().startswith(b["key"]) for c in cases) for b in r["breakdown"]))
    check(f"{kind} {d} under 5 s ({took:.2f})", took < 5)
for shift in ("night", "morning", "afternoon"):
    code, r = get(f"/api/er/period?kind=quarter&date={today}&shift={shift}")
    check(f"quarter {shift}", actual(r) == expected(D(r["period"]["from"]), D(r["period"]["until"]), shift))
    check(f"quarter {shift} time per ESI", actual_esi(r) == expected_esi(D(r["period"]["from"]), D(r["period"]["until"]), shift))
    check(f"quarter {shift} triage time per ESI", actual_triage(r) == expected_triage(D(r["period"]["from"]), D(r["period"]["until"]), shift))

one = (today - timedelta(days=3)).isoformat()
_, day = get(f"/api/er/summary?date={one}&shift=all")
_, wk = get(f"/api/er/period?kind=week&date={one}")
part = next(b for b in wk["breakdown"] if b["key"] == one)
check("a day in the week equals the daily page", actual(part) == actual(day), (actual(part), actual(day)))

for back in (0, 1, 3, 200):
    for shift in ("all", "night", "morning", "afternoon"):
        d = today - timedelta(days=back)
        code, r = get(f"/api/er/summary?date={d}&shift={shift}")
        check(f"daily page {back} days back, {shift}: time per ESI", code == 200 and actual_esi(r) == expected_esi(d, d, shift), (actual_esi(r), expected_esi(d, d, shift)))
        check(f"daily page {back} days back, {shift}: triage time per ESI", actual_triage(r) == expected_triage(d, d, shift), (actual_triage(r), expected_triage(d, d, shift)))
code, text = get(f"/api/er/summary.csv?date={one}&shift=all")
check("daily CSV has the ESI table", code == 200 and "\r\n" + ",".join(f'"{"" if v is None else v}"' for v in expected_esi(D(one), D(one))[2]) + "\r\n" in text, text)
check("daily CSV has the triage table", "\r\n" + ",".join(f'"{"" if v is None else v}"' for v in ("รวม", *expected_triage(D(one), D(one))[-1][1:])) + "\r\n" in text, text)

code, text = get(f"/api/er/period.csv?kind=fiscal&date={today}")
check("CSV opens in Excel as Thai", code == 200 and text.startswith("\ufeff") and "ปีงบประมาณ" in text and "\r\n" in text)
_, full = get(f"/api/er/period?kind=fiscal&date={today}")
check("no HN, VN or arrival time leaves", all("SECRET" not in t and "arrived" not in t for t in (text, json.dumps(full))))
for bad in ("", "kind=day", "kind=week&date=x", "kind=week&date=2026-02-30", "kind=year&date=9999-12-31", "kind=week&shift=x",
            "kind=week&date=2026-01-01';--", f"kind=month&date={today + timedelta(days=40)}"):
    code, r = get("/api/er/period?" + urllib.request.quote(bad, safe="=&"))
    check(f"refused: {bad or 'nothing'}", code == 400 and r["ok"] is False and r["message"], (code, r))
if "--keep" in sys.argv:
    print("kept,", passed, "checks passed")
    raise SystemExit

wanted = [("fiscal", date(today.year - 1, 11, 1)), ("year", date(today.year - 1, 1, 1)), ("quarter", today - timedelta(days=100)), ("year", today)]
before = [get(f"/api/er/period?kind={k}&date={d}")[1] for k, d in wanted]
old_day = today - timedelta(days=200)
day_before = get(f"/api/er/summary?date={old_day}&shift=all")[1]
sql("select app_private.purge_expired(90)")
left = int(sql(f"select count(*) from app.encounter where status='closed' and merged_into is null and current_location='er' and departed_at < now() - interval '92 days'"))
check("old case detail is gone", left == 0, left)
after = [get(f"/api/er/period?kind={k}&date={d}")[1] for k, d in wanted]
for (k, d), b, a in zip(wanted, before, after):
    check(f"{k} {d} is the same after the detail is deleted, median included", a == b and a["los"]["median_min"] is not None)
check("the daily page keeps time per ESI after the detail is deleted", get(f"/api/er/summary?date={old_day}&shift=all")[1]["esi_los"] == day_before["esi_los"] != None)
check("and triage time per ESI", get(f"/api/er/summary?date={old_day}&shift=all")[1]["esi_triage"] == day_before["esi_triage"] != None)
saved = sql("select string_agg(los_minutes::text || triage_minutes::text || summary::text, '') from app.er_daily_summary")
check("saved days hold no HN", saved and "SECRET" not in saved)

lost = date(today.year - 1, 11, 20)
sql(f"update app.er_daily_summary set los_minutes = null, triage_minutes = null where day = '{lost}'")
_, r = get(f"/api/er/period?kind=month&date={lost}")
check("a day saved before this version blanks the median and says so", r["los"]["median_min"] is None and r["los"]["median_lost"] and r["esi_los"] is None and r["esi_triage"] is None
      and r["counts"]["total"] == expected(D(r["period"]["from"]), D(r["period"]["to"]))["total"])
_, r = get(f"/api/er/period?kind=month&date={date(today.year - 1, 12, 20)}")
check("other months keep theirs", r["los"]["median_min"] is not None)
code, r = get(f"/api/er/summary?date={lost}&shift=all")
check("and its daily page still opens, without time per ESI", code == 200 and r["counts"]["total"] and r["esi_los"] is None and r["esi_triage"] is None)
print(f"\n{passed} checks passed")
