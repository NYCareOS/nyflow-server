# NYFlow Notify (Phase 1 Foundation + Phase 2 MVP)

บริการกลางแจ้งเตือนสำหรับ **NYFlow Insight + NYFlow Journey + NYFlow Monitor → MOPH Notify** (โรงพยาบาลน้ำยืน) พัฒนาตาม [NYFlow-Notify-PRD-v1.0.md](../docs/NYFlow-Notify-PRD-v1.0.md)

## ขอบเขตความปลอดภัย (Privacy & Governance)
- **Routine Zone เท่านั้น:** แยก schema `notify` บน PostgreSQL 16 ห้ามเชื่อมต่อ Research R2R DB (`opd-timer` / `nyflow-link`)
- **ไม่มี PHI ออกภายนอก:** `privacy.ts` และ `templates.ts` ตรวจบล็อก HN, VN, CID, UID, ชื่อ-สกุล และ token ทุกครั้งก่อนลง outbox และก่อนส่งออก
- **Safe by default:** กฎ MVP ทั้ง 5 ข้อเริ่มที่ `enabled=FALSE` + `dry_run=TRUE`, และกฎที่ยังขาดข้อมูลจริง (`JRN-001`, `JRN-002`) ถูกล็อก `data_available=FALSE`
- **No unverified MOPH Notify API:** ใช้ `SimulatedProviderAdapter` เป็นค่าเริ่มต้น (บันทึกว่า "จำลอง" ไม่มีข้อความออกจริง) หรือ `SandboxWebhookAdapter` ที่จำกัดส่งเฉพาะ route ที่ `sandbox=TRUE` เท่านั้น

## โครงสร้างหลัก
- `db/migrations/` — Schema 13 ตารางใน PostgreSQL 16 (`001`–`005` มีทั้งไฟล์ขึ้น `up` และไฟล์ถอย `down`)
- `src/qualityGate.ts` & `src/privacy.ts` — Data Quality Gate, Small-cell suppression (`n < 5`), PHI/UID/Research blocker
- `src/templates.ts` — เทมเพลตภาษาไทย plain-text (Daily Brief 08:00, Alert, Recovery) + variable allowlist
- `src/ruleEngine.ts` — State machine (`NORMAL → PENDING → OPEN → ACKNOWLEDGED → RECOVERY_PENDING → RESOLVED`), hysteresis, cooldown, `STALE ≠ RECOVERY`, Daily Brief dedup (`Asia/Bangkok`)
- `src/collectors.ts` & `src/scheduler.ts` — ตัวดึงยอดรวมจาก `NYFlow Insight` (`/health`, `/api/data`) + ตัวตั้งเวลาและ worker loop
- `src/outboxWorker.ts` & `src/sandboxAdapter.ts` — Atomic lease (`FOR UPDATE SKIP LOCKED`), exponential backoff + `Retry-After`, `UNKNOWN` timeout handling, Sandbox adapter
- `src/rbac.ts`, `src/api.ts`, `src/httpServer.ts` — Internal REST API (`/api/v1/notify/*`), `/health`, RBAC ฝั่งเซิร์ฟเวอร์
- `public/` — **NYFlow Notify Console** (`/`) และ **Shared Alert Strip** (`/alert-strip.js`) สำหรับฝังในหน้า Insight/Journey

## การเตือนทำงานอย่างไร
- **โหมดทดลอง (`dry_run`):** กฎเดินครบทุกขั้นเหมือนจริง และบันทึกข้อความที่จะส่งพร้อมเวลาไว้ในประวัติการส่ง แต่ไม่ส่งออก เมื่อเปลี่ยนเป็นส่งจริง เหตุการณ์ทดลองที่ค้างจะถูกปิดและเริ่มนับใหม่
- **เตือนย้ำห่างขึ้น:** นับจากเปิดเหตุ 15, 30 นาที, 1, 2, 4 ชั่วโมง แล้วทุก 4 ชั่วโมง กด "รับทราบ" แล้วหยุดย้ำ
- **แย่ลง:** ถ้าสูงกว่าค่าที่เตือนครั้งก่อนตั้งแต่ 5 จุดร้อยละ เตือนทันทีแม้กดรับทราบแล้ว
- **สรุปเช้า 08:00 น.:** รอข้อมูลสดได้ถึง 08:30 น. และถ้าระบบดับตอนเช้า ส่งตามให้ได้ถึง 12:00 น. วันละ 1 ครั้ง
- **เลขเตียงตรง:** ใช้เทียบเกณฑ์เท่านั้น อ่านจากพอร์ต 8091 ของ Insight ในเครือข่ายภายในของ Docker ด้วย `INTERNAL_BEDS_KEY` ข้อความ หน้าเว็บ และ log ใช้เลขปัด ถ้าอ่านเลขตรงไม่ได้ จะตัดสินจากเลขปัดแทน และบอกในแท็บ "สุขภาพระบบ"
  - ข้อความอาจดูต่ำกว่าเกณฑ์ เช่น ใช้จริง 72 จาก 80 (90%) แต่เขียนว่า "ใช้ราว 70"
  - คนที่รู้เกณฑ์และเห็นเวลาที่เตือน อาจเดาเลขเตียงรวมตอนนั้นได้ ไม่มีข้อมูลผู้ป่วย
  - ค่าที่เตือนครั้งล่าสุดเก็บเป็นเลขตรงในฐาน Notify จนกว่าเหตุจะปิด จึงอาจอยู่ในไฟล์สำรอง
- **แถบใน Dashboard และ Journey:** Insight อ่านสรุปเหตุที่ยังเปิดอยู่จาก `GET /api/v1/notify/dashboard-strip` ในเครือข่ายภายในของ Docker ด้วย `INTERNAL_ALERTS_KEY` กุญแจนี้อ่านได้เส้นทางเดียว เข้าหน้าจัดการหรือกดรับทราบไม่ได้ ข้อมูลที่ส่งมีแค่ชนิดกฎ ระดับ สถานะ และคำเตือน ไม่มีเลขเตียง ชื่อหน่วยที่ตั้งเอง หรือหมายเหตุ
  - `update.sh` สร้างกุญแจให้เอง ถ้าไม่มีกุญแจ แถบจะบอกว่าตรวจสอบการแจ้งเตือนไม่ได้ แต่รายงานยังใช้ได้ตามปกติ
  - จอภาพรวมที่เปิดด้วยใบรับรองหรือ IP ไม่แสดงแถบนี้
- **รับทราบจาก LINE:** ค่าเริ่มต้นเปิด ปิดด้วย `NOTIFY_LINE_ACK=false` ปุ่มขึ้นเมื่อเครื่องช่วยส่งตั้ง `ACK_*` แล้ว เฉพาะหน่วย IPD และ INFRA ดู [nyflow-ack](../nyflow-ack/README.md)
- **เครื่องช่วยส่งเฝ้า Notify:** ดู [nyflow-relay](../nyflow-relay/README.md)

## การส่งข้อความและการแก้ปัญหา
| สถานะ | ความหมาย | ต้องทำอะไร |
|---|---|---|
| จำลอง | ตัวส่งอยู่โหมดทดลอง ไม่มีข้อความเข้า LINE | ไม่ต้องทำ |
| พักไว้ | หยุดส่งทั้งหมดอยู่ หรือกฎ ปลายทาง หรือช่องทางถูกปิด | เปิดสิ่งที่ปิดไว้เมื่อพร้อม ข้อความที่พักไว้จะออกทันที |
| ไม่ทราบผล | ส่งออกไปแล้วแต่ไม่รู้ว่าถึงไหม ระบบไม่ส่งซ้ำเอง | เปิดกลุ่ม LINE ดู แล้วกด "ถึงแล้ว" หรือ "ไม่ถึง ส่งใหม่" |
| ส่งไม่สำเร็จ | ลองครบแล้วหรือถูกปฏิเสธ | แก้สาเหตุ แล้วให้ผู้มีสิทธิ์ `IT_OPERATOR` กด "ส่งซ้ำ" |

- **หยุดส่งทั้งหมด:** กดได้ในหน้าประวัติการส่ง ต้องใส่เหตุผล ระบบยังตรวจและแสดงเหตุการณ์ตามเดิม
- **สิทธิ์:** `NOTIFY_ADMIN` หยุดส่ง เปิดส่ง และยืนยันผลได้ แต่กด "ส่งซ้ำ" ไม่ได้ ต้องใช้ `IT_OPERATOR`
- **ไม่มีปลายทางส่ง:** ป้ายนี้ขึ้นที่เหตุการณ์ เมื่อไม่มีปลายทางที่เปิดไว้ตรงกับหน่วยและระดับ
- **เปลี่ยนปลายทาง:** การอนุมัติเดิมจะถูกล้าง ปลายทางจริงต้องอนุมัติใหม่ก่อนเปิดใช้

## การรันและทดสอบ
```bash
npm install
npm run typecheck
npm run build
npm test
```

### รันทดลองบนเครื่อง (In-Memory Demo Mode + Mock Adapter)
```bash
NOTIFY_ADMIN_TOKEN=dev-admin-token-1234 npm run dev
# เปิด http://127.0.0.1:8095 และใส่ token ด้านบน
```

### รันร่วมกับ PostgreSQL 16 จริง
```bash
docker compose up -d
psql "$DATABASE_URL" -f db/migrations/001_notify_schema.up.sql
psql "$DATABASE_URL" -f db/migrations/002_seed_mvp_rules.up.sql
psql "$DATABASE_URL" -f db/migrations/003_fix_mon001_metric.up.sql
psql "$DATABASE_URL" -f db/migrations/004_delivery_safety.up.sql
psql "$DATABASE_URL" -f db/migrations/005_trial_and_worsening.up.sql
NOTIFY_ADMIN_TOKEN=dev-admin-token-1234 DATABASE_URL="$DATABASE_URL" npm run start
```

### การย้อนกลับ (Rollback)
**กลับไปใช้ v1.0.4 ถึง v1.2.0-rc.4:** สำรองฐานก่อน หยุด Notify รันไฟล์ถอยของ `005` แล้วจึงเปิดโปรแกรมรุ่นเก่า
```bash
docker compose stop notify
docker compose exec -T notify-db psql -U notify -d notify -v ON_ERROR_STOP=1 < nyflow-notify/db/migrations/005_trial_and_worsening.down.sql
docker compose exec -T notify-db psql -U notify -d notify -c "DELETE FROM notify._schema_migrations WHERE filename = '005_trial_and_worsening.up.sql'"
```
เหตุการณ์ทดลองที่ค้างจะถูกปิดให้ก่อน เพราะรุ่นเก่าแยกไม่ออกว่าเป็นของทดลอง

**กลับไปใช้โปรแกรม v1.0.3:** ถอย `005` ตามด้านบนก่อน แล้วรันไฟล์ถอยของ `004` จึงเปิดโปรแกรมรุ่นเก่า
```bash
docker compose stop notify
docker compose exec -T notify-db psql -U notify -d notify -v ON_ERROR_STOP=1 < nyflow-notify/db/migrations/004_delivery_safety.down.sql
docker compose exec -T notify-db psql -U notify -d notify -c "DELETE FROM notify._schema_migrations WHERE filename = '004_delivery_safety.up.sql'"
```
รันจากโฟลเดอร์หลักของ suite ถ้าบรรทัดสุดท้ายแจ้งว่าไม่มีตารางนี้ ให้ข้ามได้ บรรทัดนี้ทำให้ `update.sh` ขึ้น `004` ให้ใหม่เมื่ออัปเดตครั้งหน้า ถ้าไม่ลบ โปรแกรมรุ่นใหม่จะทำงานกับฐานเก่าไม่ได้

สิ่งที่เปลี่ยนเมื่อถอย: สถานะ "จำลอง" กลายเป็น "ยกเลิก" ข้อความที่ส่งค้างกลางทางกลายเป็น "ไม่ทราบผล" และปุ่มหยุดส่งทั้งหมดหายไป **ถ้าหยุดส่งอยู่ รุ่นเก่าจะส่งข้อความที่พักไว้ทันทีที่เปิด**

**ลบตารางของ Notify ทั้งหมด** (ประวัติหายหมด):
```bash
psql "$DATABASE_URL" -f db/migrations/005_trial_and_worsening.down.sql
psql "$DATABASE_URL" -f db/migrations/004_delivery_safety.down.sql
psql "$DATABASE_URL" -f db/migrations/003_fix_mon001_metric.down.sql
psql "$DATABASE_URL" -f db/migrations/002_seed_mvp_rules.down.sql
psql "$DATABASE_URL" -f db/migrations/001_notify_schema.down.sql
```
