"""Remove each login guard in turn and prove that test_staff_login.py then fails at the check for that guard.
Each guard gets its own database (copied from an unused one) and app container, a few at a time.
Run ONLY against a throwaway Postgres with synthetic data.

usage: python3 scripts/test_staff_guards.py <db-container> <docker-network> <app-image> <first-free-port>
"""
import subprocess
import sys
import tempfile
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

DB, NET, IMAGE, PORT = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4])
ROOT = Path(__file__).resolve().parents[1]
V, S, L = "server.py", "staff.py", "linkauth.py"
GUARDS = [
    ("none (all guards on)", None, V, "", ""),
    ("actor comes from the session", "each record carries the person", V, "(request_staff_id.get() or actor_id,)", "(actor_id,)"),
    ("saved only for the person who pressed", "a request pressed by A is not saved as B", V, 'if body.get("staff_id") != who["id"]:', "if False:"),
    ("ER writes need a person", "each record carries the person", S, 'return self.enabled and method == "POST" and path.startswith(STAFF_PREFIXES) and point != "reg"', "return False"),
    ("card writes need a person", "card registration carries the person", S, 'STAFF_PREFIXES = ("/api/triage/", "/api/cards/", ', 'STAFF_PREFIXES = ("/api/triage/", '),
    ("idle timeout", "idle for longer than the limit", S, '"x.last_seen_at > clock_timestamp() - make_interval(mins => %s)"', '"%s > 0"'),
    ("background refresh does not count as use", "background refresh does not keep a login alive", S, "if touch else f", "if True else f"),
    ("12-hour limit", "12-hour limit", S, "and x.expires_at > clock_timestamp()", ""),
    ("ended logins stay ended", "a copied cookie is dead after logout", S, "and x.revoked_at is null and x.expires", "and x.expires"),
    ("one person per browser", "logging in as someone else ends the first login", S, "            if old_token:\n", "            if False:\n"),
    ("lock after 5 wrong PINs", "locked after 5 wrong PINs", S, "MAX_FAILS, LOCK_MIN = 5, 5", "MAX_FAILS, LOCK_MIN = 500, 5"),
    ("temporary PIN must be changed", "temporary PIN must be replaced", S, "if must_change and not new_pin:", "if False:"),
    ("easy PINs refused", "weak PIN refused", S, "if len(steps) == 1 and steps <= {0, 1, 9} or pin == staff_code:", "if False:"),
    ("only supervisors manage accounts", "a nurse cannot manage accounts", V, 'if admin and not who["supervisor"]:', "if False:"),
    ("only the head nurse cuts duplicate cases", "a nurse cannot cut a duplicate case", V, "head_nurse = path in SUPERVISOR_PATHS", "head_nurse = False"),
    ("PIN reset cuts off", "PIN reset ends the login", S, '            self._revoke(conn, row[0])\n            self._audit(conn, "pin_reset"', '            self._audit(conn, "pin_reset"'),
    ("refused writes are logged", "refused write is logged", V, 'STAFF.denied("write_denied", None, ws, ip, path)', "pass"),
    ("registration desk kept out of the ER login", "registration desk cannot use the ER login", L, '"/api/er/", "/api/staff/")', '"/api/er/")'),
    ("ER can search HN", "ER point code searches HN", L, 'in ANY_POINT:\n        return "any"', 'in ANY_POINT:\n        return "reg" if path == "/api/lookup" else "any"'),
    ("registration commands kept out of the ER code", "ER point code is still refused at /api/bind", L, 'REG_PATHS = {"/", "/api/bind", "/api/correct"}', 'REG_PATHS = {"/"}'),
    # The rest run in shift mode (LINK_STAFF_SHIFT=true).
    ("shift: none (all guards on)", None, V, "", ""),
    ("shift: ends with the shift", "the end of the shift ends the login", S, "and x.expires_at > clock_timestamp()", ""),
    ("shift: old logins stay dead", "a login from before shift mode does not come back", S, "= {shift_end(0) % SHIFT_S} and", ">= 0 and"),
    ("shift: PIN again for accounts", "managing accounts later in the shift asks for the PIN again", S, "(%s = 0 or", "(%s >= 0 or"),
    ("shift: PIN again before cutting a case", "cutting a case later in the shift asks for the PIN again", V, "touch=True, fresh=admin)", "touch=True, fresh=admin and not head_nurse)"),
    ("shift: end on the boundary", "login lasts to the end of a shift", S, "+ SHIFT_GRACE_S\n", "+ SHIFT_GRACE_S + 60\n"),
    ("login history cannot be changed", "login history cannot be changed", "sql", "drop trigger staff_audit_append_only on app.staff_audit", ""),
]


def sh(*a, check=True):
    p = subprocess.run(a, capture_output=True, text=True)
    if check and p.returncode:
        raise RuntimeError(p.stderr.strip()[-300:])
    return (p.stdout + p.stderr).strip()


def psql(db, q):
    sh("docker", "exec", DB, "sh", "-c", 'psql -U "$POSTGRES_USER" -d "$1" -q -v ON_ERROR_STOP=1 -c "$2"', "_", db, q)


def run(i):
    name, expect, target, old, new = GUARDS[i]
    shift = "true" if name.startswith("shift: ") else ""
    app, port, db = f"{DB}-g{i}", PORT + i, f"guard{i}"
    with tempfile.TemporaryDirectory(dir="/tmp") as tmp:
        try:
            mount = []
            if target == "sql":
                psql(db, old)
            elif old:
                text = (ROOT / "app" / target).read_text()
                if text.count(old) != 1:
                    return name, False, f"guard text found {text.count(old)} times"
                f = Path(tmp) / target
                f.write_text(text.replace(old, new))
                mount = ["-v", f"{f}:/srv/app/{target}:ro"]
            env = sh("docker", "exec", DB, "sh", "-c", 'echo "postgresql://$POSTGRES_USER:$POSTGRES_PASSWORD@' + DB + ":5432/" + db + '"')
            sh("docker", "run", "-d", "--name", app, "--network", NET, "-p", f"127.0.0.1:{port}:8787", *mount, "-e", f"DATABASE_URL={env}",
               "-e", "BRIDGE_TOKEN=synthetic-guard-token", "-e", "DEMO_MODE=true", "-e", "LINK_CODE_ER=11112222", "-e", "LINK_CODE_REG=33334444",
               "-e", "LINK_STAFF_LOGIN=true", "-e", f"LINK_STAFF_SHIFT={shift}", IMAGE)
            for _ in range(60):
                try:
                    urllib.request.urlopen(f"http://127.0.0.1:{port}/api/health", timeout=2)
                    break
                except OSError:
                    time.sleep(0.25)
            p = subprocess.run([sys.executable, str(ROOT / "scripts/test_staff_login.py"), f"http://127.0.0.1:{port}", f"{DB}/{db}", app, *(["--shift"] if shift else [])], capture_output=True, text=True)
            last = (p.stderr.strip().splitlines() or p.stdout.strip().splitlines() or [""])[-1]
            return name, (p.returncode == 0 if expect is None else p.returncode != 0 and f"FAIL {expect}" in p.stderr), last[:160]
        finally:
            sh("docker", "rm", "-f", app, check=False)


for i in range(len(GUARDS)):
    sh("docker", "exec", DB, "sh", "-c", 'psql -U "$POSTGRES_USER" -d postgres -q -v ON_ERROR_STOP=1 -c "create database guard$1 template $POSTGRES_DB"', "_", str(i))
with ThreadPoolExecutor(4) as ex:
    results = list(ex.map(run, range(len(GUARDS))))
for name, ok, last in results:
    print("PASS" if ok else "FAIL", name, "" if ok else f"-> {last}")
good = sum(ok for _, ok, _ in results)
print(f"\n{good}/{len(results)} guard runs as expected")
sys.exit(good != len(results))
