-- ผู้อนุมัติที่ยกเลิกสิทธิ์หรือเปลี่ยนสิทธิ์อนุมัติคนล่าสุดจากหน้าเว็บ ว่าง = IT ทำด้วยคำสั่ง
ALTER TABLE people ADD COLUMN changed_by TEXT;
