"""Create .env once, then on later runs add new secrets from .env.example. No Docker operations.

  python3 setup.py --production   new machine for real work: no synthetic data, HTTPS and personal login on
  python3 setup.py --demo         new machine for trying it out: synthetic HiWin, patients and cards
  python3 setup.py                existing .env: add new secrets, report blanks

Existing values are never changed. New secrets are generated here and never printed.
"""
from pathlib import Path
import os
import re
import secrets
import sys

root = Path(__file__).resolve().parent
KEY = re.compile(r"^([A-Z][A-Z0-9_]*)=")


# The whole .env of a production machine. Everything left out has a default in compose.yaml; .env.example lists it all.
PRODUCTION = """\
# ===== 1. IT กรอก 7 ค่า =====
# ฐานสำรอง HiWin (บัญชีอ่านอย่างเดียว) รหัสผ่านใส่ระหว่างเครื่องหมาย ' '
DB_HOST=
DB_NAME=
DB_PASSWORD=''
SCAN_DB_PASSWORD=''
# รหัสหอ:ชื่อ:จำนวนเตียง คั่นด้วย , เช่น '02:อายุรกรรม:40,03:ศัลยกรรม:40'
WARDS=''
# ชื่อหรือ IP ของเครื่องนี้ ที่เครื่องหน้างานใช้เปิด (ไม่ใส่ https://)
HTTPS_HOST=
# IP ของเครื่อง ER ห้องบัตร และเครื่องที่ต่อเครื่องอ่านบัตร คั่นด้วย ,
LINK_ALLOWED_IPS=

# ===== 2. ตั้งไว้ให้แล้ว แก้เมื่อไม่ตรงกับหน้างาน (ค่าอื่นที่เพิ่มได้ดูใน .env.example) =====
COMPOSE_PROJECT_NAME=nyflow-suite
COMPOSE_PROFILES=server,link,notify,https
DB_USER=nyflow_ro
SCAN_DB_USER=nyflow_scan_ro
LINK_HIWIN_HOST=${DB_HOST}
LINK_DEMO_MODE=false
LINK_STAFF_LOGIN=true
LINK_REQUIRE_HTTPS=true
HTTPS_BIND=0.0.0.0

# ===== 3. ระบบสุ่มให้ ห้ามแก้หรือส่งต่อ (รหัสประจำจุด LINK_CODE_* แจ้งเฉพาะหัวหน้าจุด) =====
"""
REQUIRED = ("DB_HOST", "DB_NAME", "DB_PASSWORD", "SCAN_DB_PASSWORD", "WARDS", "HTTPS_HOST", "LINK_ALLOWED_IPS")


def settings(text: str) -> dict:
    return {m.group(1): line[m.end():].strip().strip("'\"") for line in text.splitlines() if (m := KEY.match(line))}


def fill(line: str) -> str:
    line = line.replace("@generate@", secrets.token_hex(24))
    while "@pin@" in line:
        line = line.replace("@pin@", f"{secrets.randbelow(10**8):08d}", 1)
    return line


args = sys.argv[1:]
if len(args) > 1 or (args and args[0] not in ("--demo", "--production")):
    sys.exit("ERROR: ใช้ได้แค่ python3 setup.py [--production | --demo]")
template = (root / ".env.example").read_text(encoding="utf8").splitlines(True)
env_path = root / ".env"
if not args and not env_path.exists():
    sys.exit("ERROR: เครื่องใหม่ต้องเลือกแบบติดตั้งก่อน\n"
             "  python3 setup.py --production   ใช้งานจริง: ไม่มีข้อมูลสมมติ เปิด HTTPS และล็อกอินรายคน\n"
             "  python3 setup.py --demo         ทดลอง: มีฐาน HiWin ผู้ป่วย และบัตรสมมติ")
try:
    fd = os.open(env_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
except FileExistsError:
    if args:
        sys.exit("ERROR: มี .env อยู่แล้ว ไม่ได้เปลี่ยนอะไร (แบบติดตั้งเลือกได้เฉพาะตอนสร้าง .env ครั้งแรก)")
    have = settings(env_path.read_text(encoding="utf8"))
    production = "https" in have.get("COMPOSE_PROFILES", "") and "sample" not in have.get("COMPOSE_PROFILES", "")
    # Only add generated secrets. Every other new setting has a default in compose.yaml, so an old install
    # keeps running what it ran and .env does not grow.
    missing = [line for line in template
               if (m := KEY.match(line)) and m.group(1) not in have
               and ("@generate@" in line or "@pin@" in line) and not (production and m.group(1).startswith("SAMPLE_"))]
    if (have.get("DASHBOARD_ALLOWED_IPS") or have.get("DASHBOARD_CLIENT_SHA256")) and "DASHBOARD_GATEWAY_KEY" not in have:
        missing.append("DASHBOARD_GATEWAY_KEY=@generate@\n")
    if missing:
        with open(env_path, "a", encoding="utf8") as f:
            f.write("\n# เพิ่มโดย setup.py จาก .env.example รุ่นใหม่\n" + "".join(fill(l if l.endswith("\n") else l + "\n") for l in missing))
        print("Existing .env preserved; added new settings: " + ", ".join(KEY.match(l).group(1) for l in missing))
    else:
        print("Existing .env preserved")
    blank = [k for k in REQUIRED if production and not have.get(k)]
    if blank:
        sys.exit("ERROR: ยังไม่ได้กรอกใน .env: " + ", ".join(blank))
else:
    production = args[0] == "--production"
    if production:
        template = [PRODUCTION] + [l for l in template if ("@generate@" in l or "@pin@" in l) and not l.startswith("SAMPLE_")]
    with os.fdopen(fd, "w", encoding="utf8") as f:
        f.write("".join(fill(line) for line in template))
    print("สร้าง .env แล้ว กรอก 7 ค่าในส่วนที่ 1 แล้วรัน python3 setup.py อีกครั้งเพื่อตรวจ" if production else "Created .env for local demo")
