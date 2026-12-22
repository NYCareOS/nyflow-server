#!/usr/bin/env bash
# NYFlow Suite — ตรวจว่าระบบทำงานจริง ไม่ใช่แค่ container ขึ้น
#   ./status.sh      แสดงผลทุกข้อ  exit 0 = ปกติ, 1 = มีข้อที่ต้องแก้ (ใช้กับ cron หรือตัวเฝ้าระวังได้)
# ตรวจ: บริการทุกตัว, ข้อมูลจาก HiWin ยังเดินไหม, คิวส่งแจ้งเตือนค้างไหม, เครื่องอ่านบัตร ER, พื้นที่ดิสก์, อายุชุดสำรองรายวัน
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
PS_OUT="$(docker compose ps -a --format '{{.Service}} {{.State}} {{.Health}}' 2>/dev/null </dev/null)"
DOCKER_ROOT="$(docker info --format '{{.DockerRootDir}}' 2>/dev/null </dev/null)"
PS_OUT="$PS_OUT" DOCKER_ROOT="$DOCKER_ROOT" exec python3 -I - <<'PY'
import json, os, shutil, sys, urllib.request

env = {}
for line in open(".env", encoding="utf8"):
    k, sep, v = line.strip().partition("=")
    if sep and not k.startswith("#"):
        env[k] = v.strip("'\"")
profiles = set((env.get("COMPOSE_PROFILES") or "").split(","))
bad = warn = 0


def say(level, text):
    global bad, warn
    bad += level == "x"
    warn += level == "!"
    print({"ok": "  ✓", "!": "  !", "x": "  ✗"}[level], text)


def host(bind_key):
    b = env.get(bind_key) or "127.0.0.1"
    return "127.0.0.1" if b in ("0.0.0.0", "") else b


def get(url):
    try:
        with urllib.request.urlopen(url, timeout=8) as r:
            return json.loads(r.read().decode("utf8"))
    except Exception as e:  # noqa: BLE001
        return {"_error": type(e).__name__}


print("บริการ")
rows = [l.split() for l in os.environ.get("PS_OUT", "").splitlines() if l.strip()]
if not rows:
    say("x", "อ่านสถานะ docker compose ไม่ได้")
for r in rows:
    svc, state, health = r[0], r[1], (r[2] if len(r) > 2 else "")
    ok = state == "running" and health in ("", "healthy")
    say("ok" if ok else "x", f"{svc}: {state} {health}".strip())

print("ข้อมูล")
if "server" in profiles:
    h = get(f"http://{host('SERVER_BIND')}:{env.get('WEB_PORT', '8081')}/health")
    data = h.get("data", h.get("_error"))
    say("ok" if data == "ok" else "x", f"ข้อมูลจาก HiWin: {data} (ดึงล่าสุด {h.get('fetchedAt') or '-'})")
if "notify" in profiles:
    n = get(f"http://127.0.0.1:{env.get('NOTIFY_PORT', '8095')}/health")
    st = n.get("status", n.get("_error"))
    say("ok" if st == "ok" else "x", f"Notify: {st}")
    age = n.get("oldest_pending_age_sec") or 0
    if age > 600:
        say("x", f"Notify: ข้อความค้างในคิว {n.get('outbox_backlog')} รายการ นานสุด {age // 60} นาที")
if "link" in profiles:
    l = get(f"http://{host('LINK_BIND')}:{env.get('LINK_PORT', '8787')}/api/health")
    say("ok" if l.get("ok") and l.get("db") else "x", f"Link (ER): {'ok' if l.get('ok') else l.get('_error') or 'db error'}")
    if l.get("demo_mode"):
        say("!", "Link เปิดโหมดสาธิตอยู่ (LINK_DEMO_MODE=true)")
    if l.get("ok") and not (l.get("bridge") or {}).get("online"):
        say("!", "เครื่องอ่านบัตร ER ไม่ได้ต่ออยู่ (ตรวจตัวเชื่อมบนเครื่อง ER)")

print("ดิสก์")
for label, path in (("Docker", os.environ.get("DOCKER_ROOT") or "/var/lib/docker"), ("โฟลเดอร์ระบบ", ".")):
    try:
        u = shutil.disk_usage(path)
    except OSError:
        continue
    pct = round(u.used * 100 / u.total)
    say("x" if pct >= 90 else "!" if pct >= 80 else "ok", f"{label}: ใช้ {pct}% เหลือ {u.free // 2**30} GB")

print("สำรองข้อมูล")
import glob, time
daily = sorted(glob.glob("backups/daily-*/SHA256SUMS"), key=os.path.getmtime)
if not daily:
    say("!", "ยังไม่มีชุดสำรองรายวัน (ตั้งด้วย ./backup.sh --install-cron)")
else:
    hours = (time.time() - os.path.getmtime(daily[-1])) / 3600
    name = os.path.basename(os.path.dirname(daily[-1]))
    say("ok" if hours <= 36 else "!", f"สำรองรายวันล่าสุด: {name} ({hours:.0f} ชม. ที่แล้ว)")

print()
print("สรุป:", "ปกติ" if not bad and not warn else f"ต้องแก้ {bad} ข้อ, ควรดู {warn} ข้อ")
sys.exit(1 if bad else 0)
PY
