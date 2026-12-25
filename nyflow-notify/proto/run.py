#!/usr/bin/env python3
"""python3 proto/run.py <ชื่อชุด> ['{"policy":{...}}'] [S01,S02]  -> proto/out/<ชื่อชุด>/Sxx.json
ฐานทดสอบแยก 1 ฐานต่อ 1 วัน ในคอนเทนเนอร์ nynotify-alarm-pg เท่านั้น"""
import concurrent.futures as cf, json, pathlib, subprocess, sys, os, re
here = pathlib.Path(__file__).resolve().parent; notify = here.parent
name, cfg = sys.argv[1], json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
days = sys.argv[3].split(",") if len(sys.argv) > 3 else [d["id"] for f in ("scenarios.json", "scenarios-extra.json") for d in json.loads((here / f).read_text())["days"]]
PG = os.environ.get("NY_PG", "nynotify-alarm-pg"); PORT = os.environ.get("NY_PORT", "55439"); out = here / "out" / name; out.mkdir(parents=True, exist_ok=True)
migr = notify / "db/migrations"
def psql(db, sql, check=True):
    r = subprocess.run(["docker", "exec", "-i", PG, "psql", "-qU", "postgres", "-d", db, "-v", "ON_ERROR_STOP=1"], input=sql, text=True, capture_output=True)
    if check and r.returncode: sys.exit(r.stderr)
tpl = "t_" + re.sub(r"\W", "_", name).lower()
psql("postgres", f"DROP DATABASE IF EXISTS {tpl} WITH (FORCE);"); psql("postgres", f"CREATE DATABASE {tpl};")
psql(tpl, "".join(p.read_text() for p in sorted(migr.glob("*.up.sql"))))
for d in days: psql("postgres", f"DROP DATABASE IF EXISTS {tpl}_{d.lower()} WITH (FORCE);"); psql("postgres", f"CREATE DATABASE {tpl}_{d.lower()} TEMPLATE {tpl};")
def one(d):
    f = out / f"{d}.json"; f.unlink(missing_ok=True)
    c = {**cfg, "db": f"postgresql://postgres:synthetic@127.0.0.1:{PORT}/{tpl}_{d.lower()}", "out": str(f)}
    r = subprocess.run(["node", "--import", "tsx", "proto/day.ts", d, json.dumps(c)], cwd=notify, capture_output=True, text=True, timeout=280)
    return d, r.returncode, (r.stdout + r.stderr[-1500:]).strip()
bad = 0
with cf.ThreadPoolExecutor(int(os.environ.get("JOBS", "5"))) as ex:
    for d, rc, msg in ex.map(one, days):
        if rc: bad = 1; print("FAILED", d, msg)
        elif os.environ.get("V"): print(msg)
for d in days: psql("postgres", f"DROP DATABASE IF EXISTS {tpl}_{d.lower()} WITH (FORCE);")
psql("postgres", f"DROP DATABASE IF EXISTS {tpl} WITH (FORCE);")
sys.exit(bad)
