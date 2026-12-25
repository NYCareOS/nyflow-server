-- คำขอลงทะเบียนจาก QR ของหน่วย ยังกดรับทราบไม่ได้จนกว่าผู้อนุมัติจะกดอนุมัติ
CREATE TABLE requests (
  id TEXT PRIMARY KEY,                 -- เปลี่ยนทุกครั้งที่ส่งใหม่ ผู้อนุมัติจึงอนุมัติได้เฉพาะสิ่งที่เห็น
  subject_hash TEXT NOT NULL UNIQUE,   -- หนึ่ง LINE มีได้หนึ่งคำขอ
  name TEXT NOT NULL,
  scope TEXT NOT NULL,
  requested_at INTEGER NOT NULL,
  result TEXT NOT NULL DEFAULT 'waiting' CHECK (result IN ('waiting', 'refused'))
);
ALTER TABLE people ADD COLUMN approver INTEGER NOT NULL DEFAULT 0;
ALTER TABLE people ADD COLUMN approved_by TEXT;  -- ผู้อนุมัติคนล่าสุด ว่าง = ลิงก์เชิญจาก IT
