#!/usr/bin/env bash
# NYFlow Suite — สำรองฐาน Link, ฐาน Notify และไฟล์รายงานของ Server
# วิธีใช้:
#   ./backup.sh                 สำรองทันที (ชุด manual เก็บ 10 ชุดล่าสุด)
#   ./backup.sh daily           ใช้กับงานตั้งเวลา (เก็บ 14 ชุดล่าสุด)
#   ./backup.sh --install-cron  ตั้งสำรองรายวัน 02:15 เวลาไทย ใน crontab ของผู้ใช้นี้ (รันซ้ำได้ ไม่เพิ่มซ้ำ)
# ไฟล์สำรองมี HN/VN: เก็บในเครื่องนี้เท่านั้น โฟลเดอร์สิทธิ์ 700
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

SERVICES="$(docker compose config --services </dev/null)"
running() { printf '%s\n' "$SERVICES" | grep -qx "$1" && [[ -n "$(docker compose ps --status running -q "$1" </dev/null 2>/dev/null)" ]]; }

DIR="backups/$LABEL-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$DIR"
chmod 700 backups "$DIR"
fail() { echo "ERROR: $1 — ลบชุดที่ไม่สมบูรณ์ $DIR" >&2; rm -rf -- "$DIR"; exit 1; }

done_any=0
for spec in link-db:nyflow notify-db:notify; do
  svc="${spec%%:*}" db="${spec##*:}"
  if ! running "$svc"; then
    echo "    $svc ไม่ได้ทำงาน ข้าม"
    continue
  fi
  docker compose exec -T "$svc" pg_dump -U "$db" -d "$db" --no-owner </dev/null | gzip > "$DIR/$svc.sql.gz" \
    || fail "สำรอง $svc ไม่สำเร็จ"
  gzip -t "$DIR/$svc.sql.gz" || fail "ไฟล์สำรอง $svc เสีย"
  echo "    $svc -> $DIR/$svc.sql.gz ($(du -h "$DIR/$svc.sql.gz" | cut -f1))"
  done_any=1
done

if running server; then
  docker compose exec -T server tar -C /data -czf - . </dev/null > "$DIR/reports.tgz" || fail "สำรองไฟล์รายงานของ Server ไม่สำเร็จ"
  echo "    server /data -> $DIR/reports.tgz ($(du -h "$DIR/reports.tgz" | cut -f1))"
  done_any=1
fi

if [[ "$done_any" == 0 ]]; then
  rm -rf -- "$DIR"
  echo "    ยังไม่มีบริการที่ต้องสำรอง (ติดตั้งครั้งแรก)"
  exit 0
fi

{
  echo "created=$(date -Iseconds)"
  echo "version=$(git describe --tags --always --dirty 2>/dev/null || echo zip)"
} > "$DIR/INFO"
(cd "$DIR" && shopt -s nullglob && sha256sum -- *.gz *.tgz > SHA256SUMS)
chmod 600 "$DIR"/*

ls -1dt backups/"$LABEL"-* 2>/dev/null | tail -n +"$((KEEP + 1))" | while read -r old; do rm -rf -- "$old"; done
echo "    สำรองเสร็จ: $DIR (เก็บชุด $LABEL ไว้ $KEEP ชุดล่าสุด)"
