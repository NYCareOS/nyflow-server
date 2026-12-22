#!/usr/bin/env bash
# NYFlow Suite — ตรวจว่าระบบทำงานจริง ไม่ใช่แค่ container ขึ้น
#   ./status.sh      แสดงผลทุกข้อ  exit 0 = ปกติ, 1 = มีข้อที่ต้องแก้ (ใช้กับ cron หรือตัวเฝ้าระวังได้)
# ตรวจ: บริการทุกตัว, ข้อมูลจาก HiWin ยังเดินไหม, คิวส่งแจ้งเตือนค้างไหม, เครื่องอ่านบัตร ER, พื้นที่ดิสก์, อายุชุดสำรองรายวัน
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
PS_OUT="$(docker compose ps -a --format '{{.Service}} {{.State}} {{.Health}}' 2>/dev/null </dev/null)"
DOCKER_ROOT="$(docker info --format '{{.DockerRootDir}}' 2>/dev/null </dev/null)"
PS_OUT="$PS_OUT" DOCKER_ROOT="$DOCKER_ROOT" exec python3 -I - <<'PY'
import json, os, shutil, subprocess, sys, urllib.request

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
    say({"ok": "ok", "partial": "!"}.get(data, "x"), f"ข้อมูลจาก HiWin: {'มาไม่ครบ (partial)' if data == 'partial' else data} (ดึงล่าสุด {h.get('fetchedAt') or '-'})")
if "notify" in profiles:
    n = get(f"http://127.0.0.1:{env.get('NOTIFY_PORT', '8095')}/health")
    st = n.get("status", n.get("_error"))
    say("ok" if st == "ok" else "x", f"Notify: {st}")
    if n.get("sending_paused"):
        say("!", f"Notify: หยุดส่งข้อความทั้งหมดอยู่ (พักไว้ {n.get('outbox_held')} รายการ)")
    if n.get("undelivered"):
        say("x", f"Notify: ส่งไม่ถึงหรือไม่ทราบผล {n.get('undelivered')} รายการ (ดูหน้าประวัติการส่ง)")
    age = n.get("oldest_pending_age_sec") or 0
    if age > 600:
        say("x", f"Notify: ข้อความค้างในคิว {n.get('outbox_backlog')} รายการ นานสุด {age // 60} นาที")
if "link" in profiles:
    l = get(f"http://{host('LINK_BIND')}:{env.get('LINK_PORT', '8787')}/api/health")
    say("ok" if l.get("ok") and l.get("db") else "x", f"Link (ER): {'ok' if l.get('ok') else l.get('_error') or 'db error'}")
    if l.get("demo_mode"):
        say("!", "Link เปิดโหมดสาธิตอยู่ (LINK_DEMO_MODE=true)")
    if l.get("staff_login") and not l.get("staff_ready"):
        say("x", "เปิดล็อกอินรายคนแล้วแต่ยังไม่มีหัวหน้าเวร ER จะบันทึกไม่ได้ (เพิ่มตาม README)")
    if l.get("ok") and not l.get("demo_mode") and not l.get("staff_login"):
        say("!", "ER ยังไม่ได้เปิดล็อกอินรายคน (LINK_STAFF_LOGIN)")
    if l.get("ok") and not l.get("demo_mode") and not l.get("https_required"):
        say("!", "Link ยังรับ HTTP ที่ไม่เข้ารหัส (LINK_REQUIRE_HTTPS)")
    if l.get("ok") and not (l.get("bridge") or {}).get("online"):
        say("!", "เครื่องอ่านบัตร ER ไม่ได้ต่ออยู่ (ตรวจตัวเชื่อมบนเครื่อง ER)")

if "https" in profiles:
    print("HTTPS")
    name, days = env.get("HTTPS_HOST", ""), 5 if (env.get("HTTPS_TLS") or "internal") == "internal" else 21
    for label, port in (("Link", env.get("HTTPS_LINK_PORT") or "443"), ("Dashboard", env.get("HTTPS_SERVER_PORT") or "8444")):
        try:
            p = subprocess.run(["openssl", "s_client", "-connect", f"{host('HTTPS_BIND')}:{port}", "-servername", (env.get("DASHBOARD_HOST") or name) if label == "Dashboard" else name],
                               input=b"", capture_output=True, timeout=8)
            c = subprocess.run(["openssl", "x509", "-noout", "-enddate", "-checkend", str(days * 86400)], input=p.stdout, capture_output=True, timeout=8)
        except (OSError, subprocess.TimeoutExpired) as e:
            say("x", f"{label}: ตรวจใบรับรองไม่ได้ ({type(e).__name__})")
            continue
        end = c.stdout.decode().partition("notAfter=")[2].splitlines()[:1]
        if not end:
            say("x", f"{label}: ต่อ HTTPS พอร์ต {port} ไม่ได้")
        else:
            say("ok" if c.returncode == 0 else "x", f"{label}: ใบรับรองใช้ได้ถึง {end[0]}")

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
    say("ok" if hours <= 36 else "x", f"สำรองรายวันล่าสุด: {name} ({hours:.0f} ชม. ที่แล้ว)")
if not env.get("BACKUP_OFFSITE_DIR"):
    say("!", "ยังไม่มีสำเนานอกเครื่อง ถ้าดิสก์เสียจะเสียทั้งระบบและชุดสำรอง (BACKUP_OFFSITE_DIR ดู ./offsite.sh)")
else:
    try:
        hours = (time.time() - os.path.getmtime("backups/offsite.last")) / 3600
        copy = os.path.join(env["BACKUP_OFFSITE_DIR"], open("backups/offsite.last").read().strip() + ".cms")
        if not os.path.exists(copy):
            say("x", "ไม่พบสำเนานอกเครื่องล่าสุดที่ปลายทาง (mount หลุดหรือไฟล์ถูกลบ)")
        else:
            say("ok" if hours <= 36 else "x", f"สำเนานอกเครื่องล่าสุด: {os.path.basename(copy)} ({hours:.0f} ชม. ที่แล้ว)")
    except OSError:
        say("x", "ตั้งที่เก็บนอกเครื่องแล้ว แต่ยังไม่เคยคัดลอกสำเร็จ (ดู backups/backup.log)")
if glob.glob("backups/*.key"):
    say("!", "พบกุญแจเปิดสำเนาในโฟลเดอร์ backups ให้ย้ายออกจากเครื่องนี้")

print()
print("สรุป:", "ปกติ" if not bad and not warn else f"ต้องแก้ {bad} ข้อ, ควรดู {warn} ข้อ")
sys.exit(1 if bad else 0)
PY
