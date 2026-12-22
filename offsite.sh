#!/usr/bin/env bash
# NYFlow Suite — สำเนาชุดสำรองแบบเข้ารหัสไปเก็บนอกเครื่อง
# วิธีใช้:
#   ./offsite.sh --keygen <โฟลเดอร์>        สร้างกุญแจครั้งเดียว (ต้องตั้งรหัสผ่าน) กุญแจเปิดอยู่ในโฟลเดอร์นั้น เช่น USB
#   ./offsite.sh --copy backups/<ชุด>       คัดลอกชุดนั้นทันที (backup.sh daily เรียกให้เองทุกคืน)
#   ./offsite.sh --list                     แสดงสำเนานอกเครื่อง
#   ./offsite.sh --unpack <ไฟล์> <กุญแจ>    ถอดรหัสกลับเป็น backups/<ชุด> แล้วใช้ ./restore.sh ต่อ
# ปลายทางคือ BACKUP_OFFSITE_DIR ใน .env ต้องเป็นโฟลเดอร์ที่ mount จากเครื่องอื่น ถ้า mount หลุด สคริปต์จะไม่เขียนลงดิสก์ตัวเอง
# เครื่องนี้มีแค่ใบเข้ารหัส เปิดสำเนาเองไม่ได้ ถ้ากุญแจหรือรหัสผ่านของกุญแจหาย จะไม่มีใครเปิดสำเนาได้
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
umask 077
CERT=backups/offsite.crt
die() { echo "ERROR: $1" >&2; exit 1; }
setting() { sed -n "s/^$1=//p" .env | tail -1 | sed "s/^['\"]//; s/['\"]\$//"; }
command -v openssl >/dev/null || die "เครื่องนี้ไม่มี openssl"

destination() {
  DEST="$(setting BACKUP_OFFSITE_DIR)"
  [[ -n "$DEST" ]] || die "ยังไม่ได้ตั้ง BACKUP_OFFSITE_DIR ใน .env"
  [[ "$DEST" == /* && -d "$DEST" ]] || die "ไม่พบโฟลเดอร์ปลายทาง $DEST (ต้องเป็นที่อยู่เต็ม)"
  [[ "$(stat -c %d "$DEST")" != "$(stat -c %d backups)" ]] || die "$DEST อยู่บนดิสก์เดียวกับระบบ อาจเป็นเพราะ mount หลุด ให้ IT ตรวจ mount ก่อน"
}

case "${1:-}" in
  --keygen)
    OUT="${2:-}"
    [[ -d "$OUT" ]] || die "ไม่พบโฟลเดอร์เก็บกุญแจ '$OUT'"
    [[ ! -e "$CERT" ]] || die "มี $CERT อยู่แล้ว สำเนาเดิมต้องใช้กุญแจคู่เดิม ถ้าจะเปลี่ยนคู่ ให้ย้ายไฟล์นี้ออกก่อนและเก็บกุญแจเก่าไว้"
    KEY="$OUT/nyflow-offsite-$(date +%Y%m%d).key"
    [[ ! -e "$KEY" ]] || die "มี $KEY อยู่แล้ว"
    mkdir -p backups; chmod 700 backups
    echo "ตั้งรหัสผ่านของกุญแจ (จดแยกจากกุญแจ):"
    openssl req -x509 -newkey rsa:3072 -sha256 -days 7300 -subj "/CN=NYFlow offsite backup" -keyout "$KEY" -out "$CERT.new" 2>/dev/null \
      || { rm -f "$KEY" "$CERT.new"; die "สร้างกุญแจไม่สำเร็จ (รหัสผ่านต้องยาวอย่างน้อย 4 ตัวและตรงกันสองครั้ง)"; }
    mv "$CERT.new" "$CERT"
    echo "กุญแจเปิดสำเนา: $KEY"
    echo "ย้ายกุญแจออกจากเครื่องนี้ เก็บอย่างน้อย 2 ที่ ห้ามเก็บคู่กับสำเนา"
    ;;
  --copy)
    SRC="${2:-}"; SRC="${SRC%/}"
    [[ -f "$SRC/SHA256SUMS" ]] || die "ไม่พบชุดสำรอง '$SRC'"
    [[ -f "$CERT" ]] || die "ยังไม่มีกุญแจเข้ารหัส สร้างด้วย ./offsite.sh --keygen <โฟลเดอร์>"
    destination
    KEEP="$(setting BACKUP_OFFSITE_KEEP)"; KEEP="${KEEP:-30}"
    [[ "$KEEP" =~ ^[1-9][0-9]*$ ]] || die "BACKUP_OFFSITE_KEEP ต้องเป็นตัวเลขตั้งแต่ 1"
    (cd "$SRC" && sha256sum -c --quiet SHA256SUMS) || die "checksum ของชุด $SRC ไม่ตรง"
    NAME="$(basename "$SRC")"
    LOCAL="backups/.partial-offsite-$$"; PART="$DEST/.$NAME.partial"
    trap 'rm -f -- "$LOCAL" "$PART"' EXIT
    tar -C "$(dirname "$SRC")" -cf - "$NAME" | openssl cms -encrypt -binary -stream -outform DER -aes-256-gcm -out "$LOCAL" "$CERT" || die "เข้ารหัสไม่สำเร็จ"
    SUM="$(sha256sum < "$LOCAL" | cut -d' ' -f1)"
    cp "$LOCAL" "$PART" && sync "$PART" || die "เขียนไป $DEST ไม่สำเร็จ"
    [[ "$(sha256sum < "$PART" | cut -d' ' -f1)" == "$SUM" ]] || die "อ่านสำเนากลับมาแล้วไม่ตรงต้นฉบับ"
    mv "$PART" "$DEST/$NAME.cms"
    # เวลาที่คัดลอกสำเร็จล่าสุด status.sh ใช้ค่านี้ ไม่ใช้นาฬิกาของเครื่องปลายทาง
    echo "$NAME" > backups/offsite.last
    ls -1 "$DEST" | grep -E '^daily-[0-9]{8}-[0-9]{6}\.cms$' | sort -r | tail -n +"$((KEEP + 1))" | while read -r old; do rm -f -- "$DEST/$old"; done || true
    echo "    สำเนานอกเครื่อง: $DEST/$NAME.cms ($(du -h "$LOCAL" | cut -f1), เข้ารหัสแล้ว, อ่านกลับตรง)"
    ;;
  --list)
    destination
    ls -1 "$DEST" | grep '\.cms$' | sort -r || echo "ยังไม่มีสำเนา"
    ;;
  --unpack)
    FILE="${2:-}" KEY="${3:-}"
    [[ -f "$FILE" && -f "$KEY" ]] || die "ใช้: ./offsite.sh --unpack <ไฟล์ .cms> <ไฟล์กุญแจ>"
    NAME="$(basename "$FILE" .cms)"
    [[ "$NAME" =~ ^[a-z-]+-[0-9]{8}-[0-9]{6}$ ]] || die "ชื่อไฟล์สำเนาไม่ถูกต้อง"
    [[ ! -e "backups/$NAME" ]] || die "มี backups/$NAME อยู่แล้ว"
    mkdir -p backups; chmod 700 backups
    TMP="$(mktemp -d backups/.partial-unpack-XXXXXX)"
    trap 'rm -rf -- "$TMP"' EXIT
    openssl cms -decrypt -binary -inform DER -in "$FILE" -inkey "$KEY" -out "$TMP/set.tar" || die "ถอดรหัสไม่ได้ (กุญแจหรือรหัสผ่านไม่ตรง หรือไฟล์เสีย)"
    tar -C "$TMP" -xf "$TMP/set.tar" "$NAME" || die "แตกไฟล์ไม่ได้"
    (cd "$TMP/$NAME" && sha256sum -c --quiet SHA256SUMS) || die "checksum ในสำเนาไม่ตรง"
    mv "$TMP/$NAME" "backups/$NAME"
    echo "ได้ชุด backups/$NAME ตรวจต่อด้วย ./restore.sh --check backups/$NAME"
    ;;
  *) sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
