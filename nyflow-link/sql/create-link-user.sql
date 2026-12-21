-- สร้างบัญชีอ่านอย่างเดียวสำหรับ NYFlow Link (ER / ห้องบัตร) — แบบ Zero-PII
-- แยกจาก nyflow_ro (Dashboard) และ nyflow_scan_ro (ห้องยา) ตามหลักสิทธิ์น้อยที่สุด
-- แก้ 3 ค่าก่อนรัน: <DB> ชื่อฐานสำรอง HiWin, <APP_IP> IP เครื่องกลาง, <PASSWORD> รหัสผ่านใหม่
-- อ่านได้เฉพาะ 1 ตาราง 4 คอลัมน์ (ovst: vn, hn, vstdttm, cln)
-- ไม่สามารถอ่านตาราง pt (ชื่อ-สกุล, เลขบัตรประชาชน, วันเกิด), ยา หรือผลตรวจได้
CREATE USER 'nyflow_link_ro'@'<APP_IP>' IDENTIFIED BY '<PASSWORD>' WITH MAX_USER_CONNECTIONS 2;
GRANT SELECT (vn,hn,vstdttm,cln) ON `<DB>`.ovst TO 'nyflow_link_ro'@'<APP_IP>';
