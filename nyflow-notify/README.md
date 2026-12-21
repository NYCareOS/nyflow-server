# NYFlow Notify (Phase 1 Foundation + Phase 2 MVP)

บริการกลางแจ้งเตือนสำหรับ **NYFlow Insight + NYFlow Journey + NYFlow Monitor → MOPH Notify** (โรงพยาบาลน้ำยืน) พัฒนาตาม [NYFlow-Notify-PRD-v1.0.md](../docs/NYFlow-Notify-PRD-v1.0.md)

## ขอบเขตความปลอดภัย (Privacy & Governance)
- **Routine Zone เท่านั้น:** แยก schema `notify` บน PostgreSQL 16 ห้ามเชื่อมต่อ Research R2R DB (`opd-timer` / `nyflow-link`)
- **ไม่มี PHI ออกภายนอก:** `privacy.ts` และ `templates.ts` ตรวจบล็อก HN, VN, CID, UID, ชื่อ-สกุล และ token ทุกครั้งก่อนลง outbox และก่อนส่งออก
- **Safe by default:** กฎ MVP ทั้ง 5 ข้อเริ่มที่ `enabled=FALSE` + `dry_run=TRUE`, และกฎที่ยังขาดข้อมูลจริง (`JRN-001`, `JRN-002`) ถูกล็อก `data_available=FALSE`
- **No unverified MOPH Notify API:** Phase 2 ใช้ `MockProviderAdapter` เป็นค่าเริ่มต้น หรือ `SandboxWebhookAdapter` ที่จำกัดส่งเฉพาะ route ที่ `sandbox=TRUE` เท่านั้น

## โครงสร้างหลัก
- `db/migrations/` — Schema 11 ตารางใน PostgreSQL 16 (`001`–`002` up/down rollback)
- `src/qualityGate.ts` & `src/privacy.ts` — Data Quality Gate, Small-cell suppression (`n < 5`), PHI/UID/Research blocker
- `src/templates.ts` — เทมเพลตภาษาไทย plain-text (Daily Brief 08:00, Alert, Recovery) + variable allowlist
- `src/ruleEngine.ts` — State machine (`NORMAL → PENDING → OPEN → ACKNOWLEDGED → RECOVERY_PENDING → RESOLVED`), hysteresis, cooldown, `STALE ≠ RECOVERY`, Daily Brief dedup (`Asia/Bangkok`)
- `src/collectors.ts` & `src/scheduler.ts` — ตัวดึงยอดรวมจาก `NYFlow-Server` (`/health`, `/api/data`) + ตัวตั้งเวลาและ worker loop
- `src/outboxWorker.ts` & `src/sandboxAdapter.ts` — Atomic lease (`FOR UPDATE SKIP LOCKED`), exponential backoff + `Retry-After`, `UNKNOWN` timeout handling, Sandbox adapter
- `src/rbac.ts`, `src/api.ts`, `src/httpServer.ts` — Internal REST API (`/api/v1/notify/*`), `/health`, RBAC ฝั่งเซิร์ฟเวอร์
- `public/` — **NYFlow Notify Console** (`/`) และ **Shared Alert Strip** (`/alert-strip.js`) สำหรับฝังในหน้า Insight/Journey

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
NOTIFY_ADMIN_TOKEN=dev-admin-token-1234 DATABASE_URL="$DATABASE_URL" npm run start
```

### การย้อนกลับ (Rollback)
```bash
psql "$DATABASE_URL" -f db/migrations/002_seed_mvp_rules.down.sql
psql "$DATABASE_URL" -f db/migrations/001_notify_schema.down.sql
```
