#!/usr/bin/env bash
# NYFlow Suite — สร้างไฟล์ image สำหรับติดตั้ง/อัปเดตเครื่องที่ไม่มีอินเทอร์เน็ต
# รันบนเครื่องที่มีอินเทอร์เน็ตและเป็นสถาปัตยกรรมเดียวกับเครื่องจริง (ส่วนใหญ่ x86_64/amd64)
# วิธีใช้:
#   ./offline-images.sh                 ได้ไฟล์ nyflow-images-<รุ่น>-<arch>.tar.gz และ .sha256
# นำไฟล์ทั้งสองไปวางคู่กับโฟลเดอร์ระบบบนเครื่องจริง แล้วสั่ง ./update.sh --offline <ไฟล์ .tar.gz>
# ไฟล์นี้มีแต่โปรแกรม ไม่มีข้อมูลผู้ป่วยหรือรหัสใน .env
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

# เครื่อง build ไม่ต้องมี .env จริง ใช้แม่แบบแค่ให้ compose อ่านรายชื่อ image ได้
ENV_FILE=.env; [[ -f .env ]] || ENV_FILE=.env.example
ARCH="$(docker version --format '{{.Server.Arch}}')"
VERSION="$(git describe --tags --always --dirty 2>/dev/null || date +%Y%m%d)"
OUT="nyflow-images-$VERSION-$ARCH.tar.gz"
PROFILES=(--profile server --profile sample --profile link --profile notify --profile https)

echo "==> [1/3] build image ของระบบ (ดึง base image ล่าสุด)"
docker compose --env-file "$ENV_FILE" "${PROFILES[@]}" build --pull </dev/null
docker pull -q postgres:16-alpine </dev/null
docker pull -q caddy:2-alpine </dev/null

echo "==> [2/3] รวม image"
IMAGES=()
while read -r img; do IMAGES+=("$img"); done < <(docker compose --env-file "$ENV_FILE" "${PROFILES[@]}" config --images </dev/null | sort -u)
printf '    %s\n' "${IMAGES[@]}"
docker save "${IMAGES[@]}" | gzip -1 > "$OUT.part"
mv "$OUT.part" "$OUT"
sha256sum "$OUT" > "$OUT.sha256"

echo "==> [3/3] เสร็จ: $OUT ($(du -h "$OUT" | cut -f1), $ARCH)"
echo "    คัดลอก $OUT และ $OUT.sha256 ไปเครื่องจริงพร้อมไฟล์ระบบรุ่นเดียวกัน แล้วสั่ง ./update.sh --offline $OUT"
