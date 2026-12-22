#!/usr/bin/env bash
# NYFlow Suite — สคริปต์อัปเดตระบบจาก Git พร้อมรัน SQL Migration อัตโนมัติ (ไม่ลบข้อมูลเดิม)
# วิธีใช้:
#   ./update.sh                 ดึงโค้ดล่าสุดจาก branch ปัจจุบัน (เช่น main) + migrate + rebuild
#   ./update.sh v1.2.0          สลับไปยัง Git tag/branch ที่ระบุ + migrate + rebuild
#   ./update.sh --skip-pull     ข้ามการดึง Git (รันเฉพาะ SQL migration + rebuild)
#   ./update.sh --offline FILE  เครื่องไม่มีอินเทอร์เน็ต: โหลด image จากไฟล์ของ offline-images.sh แทนการ build
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

SKIP_PULL=0
TARGET_REF=""
OFFLINE_FILE=""

usage() {
  cat <<'EOF'
วิธีใช้: ./update.sh [ตัวเลือก | ชื่อ tag/branch]

  (ไม่ใส่พารามิเตอร์)   ดึงโค้ดล่าสุดจาก Git (fast-forward), รัน SQL migration ใหม่ และรีบิลด์บริการ
  <tag หรือ branch>     สลับไปยังรุ่น/สาขาที่ระบุ (เช่น v1.2.0 หรือ main) แล้วอัปเดต
  --skip-pull           ข้ามขั้นตอน git pull (ใช้กับเครื่องที่แตก ZIP หรือซิงก์ไฟล์เอง)
  --offline <ไฟล์>      เครื่องไม่มีอินเทอร์เน็ต: ข้าม git pull และโหลด image จากไฟล์ nyflow-images-*.tar.gz
  -h, --help            แสดงข้อความนี้
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --skip-pull)
      SKIP_PULL=1
      shift
      ;;
    --offline)
      OFFLINE_FILE="${2:-}"
      [[ -n "$OFFLINE_FILE" && -f "$OFFLINE_FILE" ]] || { echo "ERROR: ไม่พบไฟล์ image '$OFFLINE_FILE'" >&2; exit 1; }
      SKIP_PULL=1
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      echo "ERROR: ไม่รู้จักตัวเลือก '$1' (ดูวิธีใช้ด้วย ./update.sh --help)" >&2
      exit 1
      ;;
    *)
      if [[ -n "$TARGET_REF" ]]; then
        echo "ERROR: ระบุ tag/branch ได้เพียง 1 ค่าเท่านั้น" >&2
        exit 1
      fi
      TARGET_REF="$1"
      shift
      ;;
  esac
done

echo "==> [1/5] ตรวจสอบเครื่องมือและไฟล์ตั้งค่า"
if ! docker compose version >/dev/null 2>&1; then
  echo "ERROR: ไม่พบคำสั่ง 'docker compose' กรุณาติดตั้ง Docker Compose ก่อน" >&2
  exit 1
fi

if [[ ! -f "compose.yaml" ]]; then
  echo "ERROR: ไม่พบ compose.yaml ใน $SCRIPT_DIR" >&2
  exit 1
fi

if [[ -f "setup.py" ]] && command -v python3 >/dev/null 2>&1; then
  # สร้าง .env ถ้ายังไม่มี หรือเติมค่าใหม่ที่ว่าง/เป็นรหัสสุ่ม โดยไม่แก้ค่าเดิม
  python3 setup.py
fi
if [[ ! -f ".env" ]]; then
  echo "ERROR: ไม่พบไฟล์ .env กรุณารัน python3 setup.py ก่อน" >&2
  exit 1
fi

if [[ -n "$OFFLINE_FILE" ]]; then
  echo "    ตรวจไฟล์ image $OFFLINE_FILE"
  if [[ -f "$OFFLINE_FILE.sha256" ]]; then
    (cd "$(dirname "$OFFLINE_FILE")" && sha256sum -c --quiet "$(basename "$OFFLINE_FILE").sha256") \
      || { echo "ERROR: checksum ไม่ตรง ไฟล์ image เสียระหว่างคัดลอก" >&2; exit 1; }
  else
    echo "    ไม่มีไฟล์ .sha256 คู่กัน ตรวจแค่ว่าแตกไฟล์ได้"
    gzip -t "$OFFLINE_FILE"
  fi
  SERVER_ARCH="$(docker version --format '{{.Server.Arch}}')"
  if [[ "$OFFLINE_FILE" != *"-$SERVER_ARCH.tar.gz" ]]; then
    echo "ERROR: ไฟล์ image ไม่ได้สร้างสำหรับเครื่องแบบ $SERVER_ARCH (ชื่อไฟล์ต้องลงท้าย -$SERVER_ARCH.tar.gz)" >&2
    exit 1
  fi
  echo "    โหลด image (ใช้เวลาสักครู่) ..."
  gzip -dc "$OFFLINE_FILE" | docker load | sed 's/^/    /'
fi

# รุ่นที่ทำงานอยู่ก่อนดึงโค้ดใหม่ ให้ชุดสำรองบันทึกรุ่นที่ตรงกับข้อมูล
export NYFLOW_BACKUP_VERSION="$(git describe --tags --always --dirty 2>/dev/null || echo zip)"

echo "==> [2/5] อัปเดตโค้ดจาก Git"
if [[ "$SKIP_PULL" -eq 1 ]]; then
  echo "    ข้ามขั้นตอนนี้ (--skip-pull)"
elif [[ ! -d ".git" ]]; then
  echo "    โฟลเดอร์นี้ไม่ได้โคลนด้วย Git (ข้าม git pull อัตโนมัติ)"
else
  if ! git diff --quiet || ! git diff --cached --quiet; then
    echo "ERROR: มีไฟล์ที่ถูกแก้ไขค้างอยู่ในเครื่อง กรุณาตรวจด้วย 'git status' และจัดการก่อนอัปเดต" >&2
    exit 1
  fi
  git fetch origin --tags --prune
  if [[ -n "$TARGET_REF" ]]; then
    if git rev-parse -q --verify "refs/tags/$TARGET_REF" >/dev/null; then
      echo "    สลับไปยัง tag: $TARGET_REF"
      git checkout --detach "refs/tags/$TARGET_REF"
    elif git rev-parse -q --verify "refs/remotes/origin/$TARGET_REF" >/dev/null; then
      echo "    สลับไปยัง branch: $TARGET_REF"
      git checkout "$TARGET_REF"
      git pull --ff-only origin "$TARGET_REF"
    else
      echo "ERROR: ไม่พบ tag หรือ branch ชื่อ '$TARGET_REF' บน origin" >&2
      exit 1
    fi
  else
    CURRENT_BRANCH="$(git symbolic-ref --short -q HEAD || true)"
    if [[ -z "$CURRENT_BRANCH" ]]; then
      echo "ERROR: ตอนนี้อยู่ในสถานะ detached HEAD กรุณาระบุชื่อรุ่น/สาขา เช่น ./update.sh main หรือ ./update.sh v1.2.0" >&2
      exit 1
    fi
    echo "    ดึงโค้ดล่าสุดของสาขา $CURRENT_BRANCH ..."
    git pull --ff-only origin "$CURRENT_BRANCH"
  fi
  echo "    รุ่นปัจจุบัน: $(git describe --tags --always --dirty 2>/dev/null || git rev-parse --short HEAD)"
fi

# ค่าใหม่ของรุ่นที่เพิ่งดึงมา
if command -v python3 >/dev/null 2>&1; then python3 setup.py; fi
SERVICES="$(docker compose config --services)"

# build และตรวจค่าตั้งก่อนแตะฐานหรือหยุดของเดิม ถ้าไม่ผ่าน บริการรุ่นเดิมยังทำงานต่อ
if [[ -z "$OFFLINE_FILE" ]]; then docker compose build; fi
if printf '%s\n' "$SERVICES" | grep -qx 'link-app'; then
  if ! docker compose run --rm --no-deps -T link-app --check-config </dev/null; then
    echo "ERROR: ค่าใน .env ใช้กับ Link รุ่นนี้ไม่ได้ (เหตุผลอยู่ด้านบน) ยังไม่ได้เปลี่ยนบริการและฐานข้อมูล แก้แล้วรัน ./update.sh --skip-pull" >&2
    exit 1
  fi
fi

echo "==> [3/5] สำรองฐานข้อมูลก่อนอัปเดต"
# ไฟล์สำรองมี HN/VN: เก็บในเครื่องนี้เท่านั้น สิทธิ์ 700 และเก็บไว้ 5 ชุดล่าสุด (ดู backup.sh)
if ! ./backup.sh pre-update; then
  echo "ERROR: สำรองไม่สำเร็จ หยุดอัปเดตโดยยังไม่แตะฐานข้อมูล" >&2
  exit 1
fi

echo "==> [4/5] ตรวจสอบและรัน SQL Migration ของฐานข้อมูล"
if printf '%s\n' "$SERVICES" | grep -qx 'link-db'; then
  docker compose up -d link-db >/dev/null
  echo "    รอ link-db พร้อมใช้งาน ..."
  READY=0
  for _ in $(seq 1 30); do
    if docker compose exec -T link-db pg_isready -h 127.0.0.1 -U nyflow -d nyflow >/dev/null 2>&1; then
      READY=1
      break
    fi
    sleep 2
  done
  if [[ "$READY" -ne 1 ]]; then
    echo "ERROR: link-db ไม่พร้อมภายใน 60 วินาที" >&2
    exit 1
  fi

  docker compose exec -T link-db psql -U nyflow -d nyflow -v ON_ERROR_STOP=1 -q <<'SQL'
CREATE SCHEMA IF NOT EXISTS app;
CREATE TABLE IF NOT EXISTS app._schema_migrations (
  filename text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
SQL

  APPLIED_COUNT=0
  SKIPPED_COUNT=0
  for sql_file in nyflow-link/db/init/[0-9][0-9]_*.sql; do
    [[ -f "$sql_file" ]] || continue
    fname="$(basename "$sql_file")"
    # 01_* และ 02_* เป็นสคริปต์สร้างฐานครั้งแรกโดย entrypoint บน volume ว่างเท่านั้น
    if [[ "$fname" == 01_* || "$fname" == 02_* ]]; then
      continue
    fi
    ALREADY="$(docker compose exec -T link-db psql -U nyflow -d nyflow -tAc \
      "SELECT 1 FROM app._schema_migrations WHERE filename = '${fname//\'/\'\'}' LIMIT 1;")"
    if [[ "$ALREADY" == "1" ]]; then
      SKIPPED_COUNT=$((SKIPPED_COUNT + 1))
      continue
    fi
    echo "    [รันใหม่] $fname"
    docker compose exec -T link-db psql -U nyflow -d nyflow -v ON_ERROR_STOP=1 -q < "$sql_file"
    docker compose exec -T link-db psql -U nyflow -d nyflow -v ON_ERROR_STOP=1 -q -c \
      "INSERT INTO app._schema_migrations (filename) VALUES ('${fname//\'/\'\'}') ON CONFLICT DO NOTHING;"
    APPLIED_COUNT=$((APPLIED_COUNT + 1))
  done
  echo "    SQL migration link-db: รันใหม่ $APPLIED_COUNT ไฟล์, ข้ามที่รันแล้ว $SKIPPED_COUNT ไฟล์"
else
  echo "    ไม่ได้เปิด profile link (ข้าม migration link-db)"
fi

if printf '%s\n' "$SERVICES" | grep -qx 'notify-db'; then
  docker compose up -d notify-db >/dev/null
  echo "    รอ notify-db พร้อมใช้งาน ..."
  READY=0
  for _ in $(seq 1 30); do
    if docker compose exec -T notify-db pg_isready -h 127.0.0.1 -U notify -d notify >/dev/null 2>&1; then
      READY=1
      break
    fi
    sleep 2
  done
  if [[ "$READY" -ne 1 ]]; then
    echo "ERROR: notify-db ไม่พร้อมภายใน 60 วินาที" >&2
    exit 1
  fi

  docker compose exec -T notify-db psql -U notify -d notify -v ON_ERROR_STOP=1 -q <<'SQL'
CREATE TABLE IF NOT EXISTS notify._schema_migrations (
  filename text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
SQL

  APPLIED_COUNT=0
  SKIPPED_COUNT=0
  for sql_file in nyflow-notify/db/migrations/[0-9][0-9][0-9]_*.up.sql; do
    [[ -f "$sql_file" ]] || continue
    fname="$(basename "$sql_file")"
    # 001 และ 002 รันโดย entrypoint ตอนสร้างฐานครั้งแรกบน volume ว่างเท่านั้น
    if [[ "$fname" == 001_* || "$fname" == 002_* ]]; then
      continue
    fi
    ALREADY="$(docker compose exec -T notify-db psql -U notify -d notify -tAc \
      "SELECT 1 FROM notify._schema_migrations WHERE filename = '${fname//\'/\'\'}' LIMIT 1;")"
    if [[ "$ALREADY" == "1" ]]; then
      SKIPPED_COUNT=$((SKIPPED_COUNT + 1))
      continue
    fi
    echo "    [รันใหม่] $fname"
    docker compose exec -T notify-db psql -U notify -d notify -v ON_ERROR_STOP=1 -q < "$sql_file"
    docker compose exec -T notify-db psql -U notify -d notify -v ON_ERROR_STOP=1 -q -c \
      "INSERT INTO notify._schema_migrations (filename) VALUES ('${fname//\'/\'\'}') ON CONFLICT DO NOTHING;"
    APPLIED_COUNT=$((APPLIED_COUNT + 1))
  done
  echo "    SQL migration notify-db: รันใหม่ $APPLIED_COUNT ไฟล์, ข้ามที่รันแล้ว $SKIPPED_COUNT ไฟล์"
else
  echo "    ไม่ได้เปิด profile notify (ข้าม migration notify-db)"
fi

echo "==> [5/5] รีบิลด์และเริ่มบริการทั้งหมด (คงข้อมูลเดิมใน volume)"
if [[ -n "$OFFLINE_FILE" ]]; then
  docker compose up -d --no-build --pull never
else
  docker compose up -d --build
fi

# แสดงบริการที่ยังไม่พร้อม: ต้อง running และ healthy เท่านั้น บริการที่ล้มแล้ววนเปิดใหม่จะเป็น running แบบไม่มีผล health ชั่วขณะ
not_ready() {
  local ps
  ps="$(docker compose ps -a --format '{{.Service}} {{.State}} {{.Health}}' </dev/null 2>/dev/null || true)"
  while read -r svc; do
    awk -v s="$svc" '$1 == s { f=1; if ($0 != s " running healthy") print } END { if (!f) print s, "missing" }' <<<"$ps"
  done <<<"$SERVICES"
}
echo "    รอตรวจสอบสถานะบริการ ..."
for _ in $(seq 1 30); do
  UNHEALTHY="$(not_ready)"
  if [[ -z "$UNHEALTHY" ]]; then
    break
  fi
  sleep 2
done

echo ""
docker compose ps -a
echo ""
if [[ -n "$UNHEALTHY" ]]; then
  echo "ERROR: อัปเดตแล้วแต่บริการต่อไปนี้ยังไม่พร้อมภายใน 60 วินาที:" >&2
  printf '    %s\n' "$UNHEALTHY" >&2
  echo "    ดูสาเหตุ: docker compose logs --tail 50 <ชื่อบริการ>" >&2
  LAST_BACKUP="$(ls -1dt backups/pre-update-* 2>/dev/null | head -1 || true)"
  if [[ -n "$LAST_BACKUP" ]]; then
    echo "    ฐานข้อมูลก่อนอัปเดตสำรองไว้ที่ $LAST_BACKUP (กู้คืนด้วย ./restore.sh --apply $LAST_BACKUP)" >&2
  fi
  exit 1
fi
echo "อัปเดต NYFlow Suite เสร็จเรียบร้อยครับ (ตรวจข้อมูลเดินด้วย ./status.sh)"
