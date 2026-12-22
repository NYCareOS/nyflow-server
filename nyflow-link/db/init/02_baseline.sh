#!/bin/bash
# รันโดย entrypoint ของ postgres ครั้งเดียวตอนสร้างฐานใหม่ (volume ว่าง) ก่อน 03_*.sql
# ผู้ป่วย บัตร และเคสสมมติใส่เฉพาะเมื่อ LINK_DEMO_MODE=true ฐานใช้งานจริงต้องเริ่มแบบไม่มีผู้ป่วยเลย
# อยู่ในวงเล็บเพราะ entrypoint อาจ source ไฟล์นี้ (Windows/ZIP ทำสิทธิ์รันหาย)
(
  set -e
  run() { psql -v ON_ERROR_STOP=1 --no-password --no-psqlrc -q -U "$POSTGRES_USER" -d "$POSTGRES_DB" "$@"; }
  # server.py ใช้บัญชีนี้เป็นผู้บันทึกของห้องบัตร จึงต้องมีเสมอ
  run -c "insert into app.app_user (id, display_name, role)
          values ('00000000-0000-4000-8000-000000000001', 'เจ้าหน้าที่ห้องบัตร', 'nurse') on conflict (id) do nothing"
  if [ "$LINK_DEMO_MODE" = "true" ]; then
    echo "NYFlow: โหมดสาธิต ใส่ผู้ป่วยและบัตรสมมติ"
    run -f /docker-entrypoint-initdb.d/demo/seed_synthetic.sql
  fi
)
