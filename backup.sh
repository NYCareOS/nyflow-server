#!/usr/bin/env bash
# NYFlow Suite — สำรองฐาน Link, ฐาน Notify, ไฟล์รายงานของ Server, CA ของ HTTPS และ .env
# ชุดที่ขาดส่วนใดส่วนหนึ่งนับว่าไม่สำเร็จ: จบด้วยรหัส 1 และไม่เก็บชุดนั้นไว้
# วิธีใช้:
#   ./backup.sh                 สำรองทันที (ชุด manual เก็บ 10 ชุดล่าสุด)
#   ./backup.sh daily           ใช้กับงานตั้งเวลา (เก็บ 14 ชุดล่าสุด)
#   ./backup.sh --install-cron  ตั้งสำรองรายวัน 02:15 เวลาไทย ใน crontab ของผู้ใช้นี้ (รันซ้ำได้ ไม่เพิ่มซ้ำ)
# ชุด daily ถูกคัดลอกแบบเข้ารหัสไปนอกเครื่องต่อ เมื่อตั้ง BACKUP_OFFSITE_DIR (ดู offsite.sh)
# ไฟล์สำรองมี HN/VN และรหัสใน .env: โฟลเดอร์สิทธิ์ 700
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

if [[ "${1:-}" == "--install-cron" ]]; then
  # cron ใช้เวลาของเครื่อง (บาง server เป็น UTC) จึงแปลง 02:15 เวลาไทยเป็นเวลาเครื่องก่อน
  if ! at="$(date -d 'TZ="Asia/Bangkok" 02:15' '+%M %H' 2>/dev/null)"; then
    echo "ERROR: แปลงเวลาไทยเป็นเวลาเครื่องไม่ได้ (ต้องใช้ GNU date) ให้ IT ตั้งงานเรียก ./backup.sh daily เอง" >&2
    exit 1
  fi
  line="$at * * * cd '$SCRIPT_DIR' && mkdir -p backups && ./backup.sh daily >> backups/backup.log 2>&1"
  if ! command -v crontab >/dev/null; then
    echo "ERROR: เครื่องนี้ไม่มี crontab ให้ IT ตั้งงานตั้งเวลาเรียก ./backup.sh daily วันละครั้งแทน" >&2
    exit 1
  fi
  current="$(crontab -l 2>/dev/null || true)"
  if printf '%s\n' "$current" | grep -qF "./backup.sh daily"; then
    echo "มีงานสำรองรายวันอยู่แล้ว ไม่ได้เพิ่มซ้ำ"
  else
    printf '%s\n%s\n' "$current" "$line" | sed '/^$/d' | crontab -
    echo "ตั้งสำรองรายวันเวลา 02:15 น. เวลาไทยแล้ว (cron ของเครื่อง: $at) ผลบันทึกที่ backups/backup.log"
  fi
  exit 0
fi

LABEL="${1:-manual}"
case "$LABEL" in
  daily) KEEP=14 ;;
  pre-update|pre-restore) KEEP=5 ;;
  manual) KEEP=10 ;;
  *) echo "ERROR: ไม่รู้จักชุด '$LABEL' (ใช้ daily, manual, pre-update หรือ pre-restore)" >&2; exit 2 ;;
esac

mkdir -p backups
chmod 700 backups
umask 077
if command -v flock >/dev/null; then
  exec 9> backups/.lock
  flock -n 9 || { echo "ERROR: มีงานสำรองอื่นทำงานอยู่ รอให้เสร็จแล้วสั่งใหม่" >&2; exit 1; }
fi
# ชุดค้างจากไฟดับหรือถูกหยุดกลางทาง ใช้กู้ไม่ได้ (ลบเฉพาะที่เก่ากว่า 1 วัน เผื่อเครื่องไม่มี flock)
find backups -maxdepth 1 -name '.partial-*' -mtime +0 -exec rm -rf -- {} +

SERVICES="$(docker compose config --services </dev/null)"
PROJECT="$(docker compose config </dev/null | sed -n 's/^name: //p')"
enabled() { grep -qx "$1" <<<"$SERVICES"; }
running() { [[ -n "$(docker compose ps --status running -q "$1" </dev/null 2>/dev/null)" ]]; }
has_volume() {
  local v
  v="$(docker volume ls -q --filter "label=com.docker.compose.project=$PROJECT" --filter "label=com.docker.compose.volume=$1" </dev/null)" \
    || { echo "ERROR: อ่านรายชื่อ volume จาก Docker ไม่ได้" >&2; exit 1; }
  [[ -n "$v" ]]
}

# ต้องมีที่ว่างอย่างน้อย 1 GB และ 2 เท่าของชุดล่าสุด
last="$(ls -1dt backups/*-*/ 2>/dev/null | head -1 || true)"
need=1048576
if [[ -n "$last" ]]; then size=$(( $(du -sk "$last" | cut -f1) * 2 )); (( size > need )) && need=$size; fi
free="$(df -Pk backups | awk 'NR==2 {print $4}')"
(( free >= need )) || { echo "ERROR: ดิสก์เหลือ $((free / 1024)) MB ต้องมีอย่างน้อย $((need / 1024)) MB จึงยังไม่สำรอง" >&2; exit 1; }

NAME="$LABEL-$(date +%Y%m%d-%H%M%S)"
FINAL="backups/$NAME"
DIR="backups/.partial-$NAME"
mkdir "$DIR"
trap 'rm -rf -- "$DIR"' EXIT
fail() { echo "ERROR: $1 จึงไม่เก็บชุด $NAME" >&2; exit 1; }

parts=""
for spec in link-db:nyflow:cards-data notify-db:notify:alerts-data; do
  IFS=: read -r svc db vol <<<"$spec"
  enabled "$svc" || continue
  if ! running "$svc"; then
    has_volume "$vol" && fail "$svc มีข้อมูลแต่ไม่ได้ทำงาน เปิดด้วย docker compose up -d $svc แล้วสั่งใหม่"
    echo "    $svc: ยังไม่เคยสร้างฐาน ข้าม"
    continue
  fi
  docker compose exec -T "$svc" pg_dump -U "$db" -d "$db" --no-owner </dev/null | gzip > "$DIR/$svc.sql.gz" \
    || fail "สำรอง $svc ไม่สำเร็จ"
  gzip -dc "$DIR/$svc.sql.gz" | tail -n 20 | grep -c '^-- PostgreSQL database dump complete' >/dev/null || fail "ไฟล์สำรอง $svc ไม่จบสมบูรณ์"
  echo "    $svc -> $FINAL/$svc.sql.gz ($(du -h "$DIR/$svc.sql.gz" | cut -f1))"
  parts+=" $svc.sql.gz"
done

# ไฟล์ใน volume อ่านผ่าน container ชั่วคราวได้ แม้ตัวบริการล้มอยู่
for spec in server:reports:reports https:https-data:https; do
  IFS=: read -r svc vol out <<<"$spec"
  enabled "$svc" && has_volume "$vol" || continue
  excludes=()
  if [[ "$svc" == server ]]; then
    excludes=(--exclude='./scan-queue.json*')
  fi
  if running "$svc"; then
    docker compose exec -T "$svc" tar "${excludes[@]}" -C /data -czf - . </dev/null > "$DIR/$out.tgz" || fail "สำรองไฟล์ของ $svc ไม่สำเร็จ"
  else
    docker compose run --rm --no-deps -T --entrypoint tar "$svc" "${excludes[@]}" -C /data -czf - . </dev/null > "$DIR/$out.tgz" || fail "สำรองไฟล์ของ $svc ไม่สำเร็จ"
  fi
  tar -tzf "$DIR/$out.tgz" >/dev/null || fail "ไฟล์สำรองของ $svc เสีย"
  echo "    $svc /data -> $FINAL/$out.tgz ($(du -h "$DIR/$out.tgz" | cut -f1))"
  if [[ "$svc" == server ]]; then
    entries=$(tar -tzf "$DIR/$out.tgz") || fail "Cannot list reports archive"
    if grep -Eq '(^|/)scan-queue[.]json' <<<"$entries"; then fail "Queue found in reports archive"; fi
  fi
  parts+=" $out.tgz"
done

if [[ -z "$parts" ]]; then
  echo "    ยังไม่มีข้อมูลที่ต้องสำรอง (ติดตั้งครั้งแรก)"
  exit 0
fi
cp .env "$DIR/suite.env" || fail "สำรอง .env ไม่สำเร็จ"
parts+=" suite.env"

{
  echo "created=$(date -Iseconds)"
  echo "version=${NYFLOW_BACKUP_VERSION:-$(git describe --tags --always --dirty 2>/dev/null || echo zip)}"
  echo "parts=${parts# }"
} > "$DIR/INFO"
# shellcheck disable=SC2086
(cd "$DIR" && sha256sum -- INFO $parts > SHA256SUMS) || fail "ทำ checksum ไม่สำเร็จ"
chmod 600 "$DIR"/*
sync
mv "$DIR" "$FINAL"

ls -1dt backups/"$LABEL"-* 2>/dev/null | tail -n +"$((KEEP + 1))" | while read -r old; do rm -rf -- "$old"; done
echo "    สำรองเสร็จ: $FINAL (เก็บชุด $LABEL ไว้ $KEEP ชุดล่าสุด)"

if [[ "$LABEL" == daily ]] && grep -Eq '^BACKUP_OFFSITE_DIR=.+' .env; then
  ./offsite.sh --copy "$FINAL" || { echo "ERROR: ชุดในเครื่องครบแล้ว แต่คัดลอกออกนอกเครื่องไม่สำเร็จ" >&2; exit 1; }
fi
