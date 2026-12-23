#!/usr/bin/env bash
# NYFlow Suite — ตรวจและกู้คืนจากชุดสำรองของ backup.sh
# วิธีใช้:
#   ./restore.sh --check backups/daily-20270101-021500   ซ้อมกู้คืน: กู้ลงฐานชั่วคราว นับแถวเทียบไฟล์สำรอง แล้วลบทิ้ง
#                                                        ไม่แตะข้อมูลจริง ใช้ตรวจเป็นประจำได้
#   ./restore.sh --apply backups/daily-20270101-021500   กู้คืนจริง: สำรองสภาพปัจจุบันก่อน หยุดบริการ แทนที่ข้อมูลทั้งหมด
#                                                        ด้วยชุดสำรอง แล้วเปิดบริการและตรวจสุขภาพ (ต้องพิมพ์ยืนยัน)
#   ./restore.sh --list                                  แสดงชุดสำรองที่มี
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

usage() { sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
MODE="${1:-}"
[[ "$MODE" == "--list" ]] && { ls -1dt backups/*-*/ 2>/dev/null | sed 's:/$::' || true; exit 0; }
[[ "$MODE" == "--check" || "$MODE" == "--apply" ]] || usage
SRC="${2:-}"
[[ -n "$SRC" && -d "$SRC" ]] || { echo "ERROR: ไม่พบโฟลเดอร์ชุดสำรอง '$SRC' (ดูรายการด้วย ./restore.sh --list)" >&2; exit 2; }
SRC="${SRC%/}"

echo "==> ตรวจไฟล์ในชุด $SRC"
if [[ -f "$SRC/SHA256SUMS" ]]; then
  (cd "$SRC" && sha256sum -c --quiet SHA256SUMS) || { echo "ERROR: checksum ไม่ตรง ไฟล์สำรองเสียหรือถูกแก้" >&2; exit 1; }
  echo "    checksum ตรงทุกไฟล์"
else
  echo "    ไม่มี SHA256SUMS (ชุดก่อนมี backup.sh) ตรวจแค่ว่าไฟล์อ่านได้"
fi
PARTS="$(sed -n 's/^parts=//p' "$SRC/INFO" 2>/dev/null || true)"
for p in $PARTS; do [[ -f "$SRC/$p" ]] || { echo "ERROR: ชุดนี้ขาดไฟล์ $p" >&2; exit 1; }; done
# ชุดจาก backup.sh รุ่นเก่าอาจข้ามบริการที่ล้มอยู่โดยไม่บอก จึงต้องเทียบกับบริการที่เปิดใช้ตอนนี้
missing=""
SERVICES="$(docker compose config --services </dev/null)"
for spec in link-db:link-db.sql.gz notify-db:notify-db.sql.gz server:reports.tgz; do
  grep -qx "${spec%%:*}" <<<"$SERVICES" && [[ ! -f "$SRC/${spec##*:}" ]] && missing+=" ${spec%%:*}"
done
if [[ -n "$missing" ]]; then
  echo "    ชุดนี้ไม่มีข้อมูลของ:$missing"
  if [[ "${NYFLOW_RESTORE_PARTIAL:-}" != "yes" ]]; then
    echo "ERROR: ชุดไม่ครบตามบริการที่เปิดใช้ ใช้ชุดอื่น หรือถ้าตั้งใจกู้เฉพาะส่วนที่มี ให้เติม NYFLOW_RESTORE_PARTIAL=yes หน้าคำสั่ง" >&2
    exit 1
  fi
fi
for f in "$SRC"/*.gz "$SRC"/*.tgz; do [[ -e "$f" ]] && gzip -t "$f"; done

# จำนวนแถวต่อตารางตามที่อยู่ในไฟล์สำรอง (นับบรรทัดระหว่าง COPY ... FROM stdin; กับ \.)
dump_counts() {
  gzip -dc "$1" | awk '
    /^COPY .* FROM stdin;$/ { t=$2; n=0; inside=1; next }
    inside && $0=="\\." { print t, n; inside=0; next }
    inside { n++ }' | sed 's/"//g' | sort
}
db_counts() { # svc user db
  docker compose exec -T "$1" psql -U "$2" -d "$3" -At -v ON_ERROR_STOP=1 -c "
    select format('%s.%s', table_schema, table_name),
           (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', table_schema, table_name), false, true, '')))[1]::text
    from information_schema.tables
    where table_type = 'BASE TABLE' and table_schema not in ('pg_catalog', 'information_schema')
    order by 1" </dev/null | tr '|' ' ' | sort
}
psql_admin() { docker compose exec -T "$1" psql -U "$2" -d postgres -v ON_ERROR_STOP=1 -q -c "$3" </dev/null; }
load_dump() { # svc user db file
  gzip -dc "$4" | docker compose exec -T "$1" psql -U "$2" -d "$3" -v ON_ERROR_STOP=1 -q --single-transaction >/dev/null
}

check_db() { # svc user
  local svc="$1" user="$2" file="$SRC/$1.sql.gz" scratch="restore_check_$$"
  [[ -f "$file" ]] || { echo "    $svc: ไม่มีในชุดนี้ ข้าม"; return 0; }
  [[ -n "$(docker compose ps --status running -q "$svc" </dev/null 2>/dev/null)" ]] \
    || { echo "ERROR: $svc ไม่ได้ทำงาน เปิดด้วย docker compose up -d $svc ก่อน" >&2; return 1; }
  psql_admin "$svc" "$user" "CREATE DATABASE $scratch"
  if ! load_dump "$svc" "$user" "$scratch" "$file"; then
    psql_admin "$svc" "$user" "DROP DATABASE IF EXISTS $scratch WITH (FORCE)" || true
    echo "ERROR: $svc กู้ลงฐานชั่วคราวไม่สำเร็จ" >&2; return 1
  fi
  local want got
  want="$(dump_counts "$file")"
  got="$(db_counts "$svc" "$user" "$scratch" | grep -Fxf <(printf '%s\n' "$want") || true)"
  psql_admin "$svc" "$user" "DROP DATABASE $scratch WITH (FORCE)"
  if [[ "$want" != "$got" ]]; then
    echo "ERROR: $svc จำนวนแถวหลังกู้ไม่ตรงไฟล์สำรอง" >&2
    diff <(printf '%s\n' "$want") <(printf '%s\n' "$got") >&2 || true
    return 1
  fi
  echo "    $svc: กู้ลงฐานชั่วคราวได้ $(printf '%s\n' "$want" | grep -c .) ตาราง $(printf '%s\n' "$want" | awk '{s+=$2} END {print s+0}') แถว ตรงไฟล์สำรองทุกตาราง"
}

echo "==> ซ้อมกู้คืนลงฐานชั่วคราว (ไม่แตะข้อมูลจริง)"
check_db link-db nyflow
check_db notify-db notify
if [[ -f "$SRC/reports.tgz" ]]; then
  tar -tzf "$SRC/reports.tgz" >/dev/null && echo "    reports.tgz: อ่านได้ $(tar -tzf "$SRC/reports.tgz" | grep -vc '/$') ไฟล์"
fi

if [[ "$MODE" == "--check" ]]; then
  echo "ซ้อมกู้คืนผ่าน: ชุด $SRC ใช้กู้คืนได้"
  exit 0
fi

echo
echo "คำเตือน: จะแทนที่ข้อมูลปัจจุบันของ Link, Notify และรายงาน Server ด้วยชุด $SRC"
echo "ระบบจะสำรองสภาพปัจจุบันไว้ก่อนในชุด pre-restore"
if [[ "${NYFLOW_RESTORE_CONFIRM:-}" != "RESTORE" ]]; then
  read -r -p "พิมพ์ RESTORE เพื่อยืนยัน: " answer
  [[ "$answer" == "RESTORE" ]] || { echo "ยกเลิก ไม่ได้เปลี่ยนอะไร"; exit 1; }
fi

echo "==> [1/4] สำรองสภาพปัจจุบันก่อนกู้"
./backup.sh pre-restore

echo "==> [2/4] หยุดบริการที่เขียนข้อมูล"
for svc in link-app notify server https; do
  if grep -qx "$svc" <<<"$SERVICES"; then docker compose stop "$svc" </dev/null >/dev/null 2>&1; fi
done

echo "==> [3/4] กู้ข้อมูล"
for spec in link-db:nyflow notify-db:notify; do
  svc="${spec%%:*}" db="${spec##*:}"
  [[ -f "$SRC/$svc.sql.gz" ]] || continue
  psql_admin "$svc" "$db" "DROP DATABASE $db WITH (FORCE)"
  psql_admin "$svc" "$db" "CREATE DATABASE $db OWNER $db"
  load_dump "$svc" "$db" "$db" "$SRC/$svc.sql.gz"
  echo "    $svc: กู้แล้ว"
done
for spec in server:reports https:https; do
  svc="${spec%%:*}" file="$SRC/${spec##*:}.tgz"
  [[ -f "$file" ]] && grep -qx "$svc" <<<"$SERVICES" || continue
  if [[ "$svc" == server ]]; then
    # The live queue is transient. Do not erase it or replay a stale queue from a legacy archive.
    docker compose run --rm --no-deps -T --entrypoint sh "$svc" -ec '
      find /data -mindepth 1 ! -name scan-queue.json -delete
      tar --exclude="scan-queue.json*" --exclude="./scan-queue.json*" -C /data -xzf -
    ' < "$file"
  else
    docker compose run --rm --no-deps -T --entrypoint sh "$svc" -c 'find /data -mindepth 1 -delete && tar -C /data -xzf -' < "$file"
  fi
  echo "    $svc /data: กู้แล้ว"
done

echo "==> [4/4] เปิดบริการและตรวจสุขภาพ"
docker compose up -d </dev/null
# แสดงบริการที่ยังไม่พร้อม: ต้อง running และ healthy เท่านั้น บริการที่ล้มแล้ววนเปิดใหม่จะเป็น running แบบไม่มีผล health ชั่วขณะ
not_ready() {
  local ps
  ps="$(docker compose ps -a --format '{{.Service}} {{.State}} {{.Health}}' </dev/null 2>/dev/null || true)"
  while read -r svc; do
    awk -v s="$svc" '$1 == s { f=1; if ($0 != s " running healthy") print } END { if (!f) print s, "missing" }' <<<"$ps"
  done <<<"$SERVICES"
}
for _ in $(seq 1 40); do
  bad="$(not_ready)"
  [[ -z "$bad" ]] && break
  sleep 3
done
if [[ -n "$bad" ]]; then
  echo "ERROR: บริการยังไม่พร้อม: $bad (ดู docker compose logs --tail=50)" >&2
  echo "สภาพก่อนกู้เก็บไว้ที่ $(ls -1dt backups/pre-restore-* | head -1)" >&2
  exit 1
fi
echo "กู้คืนเสร็จ สภาพก่อนกู้เก็บไว้ที่ $(ls -1dt backups/pre-restore-* | head -1)"
[[ -f "$SRC/suite.env" ]] && echo "ไม่ได้เปลี่ยน .env ค่าตั้งตอนสำรองอยู่ที่ $SRC/suite.env"
echo "ถ้าชุดนี้มาจากรุ่นเก่ากว่า ($(sed -n 's/^version=//p' "$SRC/INFO" 2>/dev/null)) ให้รัน ./update.sh --skip-pull เพื่อปรับโครงสร้างฐาน"
./status.sh || true
