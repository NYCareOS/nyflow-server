-- ทางเลือก: สร้างบัญชีอ่านอย่างเดียวแยกเฉพาะจับคู่สแกนห้องยา/ER (ใช้เมื่อ IT ต้องการแยกบัญชีออกจาก nyflow)
-- หากใช้บัญชีเดียว `nyflow` ตามไฟล์ create-user.sql ไม่จำเป็นต้องรันไฟล์นี้
-- NYFlow Link (ER/ห้องบัตร :8787) ใช้บัญชีนี้ร่วมด้วยได้หากตั้ง SCAN_DB_USER/SCAN_DB_PASSWORD ใน .env
-- แต่ละระบบเปิดการเชื่อมต่อสั้นๆ ครั้งละ 1 ช่องต่อการค้น จึงตั้งเพดานไว้ 4 ช่อง (2 ระบบ x 2)
-- ถ้าเคยสร้างบัญชีนี้ไว้แล้วด้วยเพดาน 2: ALTER USER 'nyflow_scan_ro'@'<APP_IP>' WITH MAX_USER_CONNECTIONS 4;
-- บัญชีนี้ค้นรายบุคคลด้วย HN จึงต้องให้ผู้มีอำนาจของ รพ. รับรองก่อนสร้าง
-- แก้ 3 ค่าก่อนรัน: <DB> ชื่อฐานสำรอง, <APP_IP> IP เครื่องกลาง, <PASSWORD> รหัสใหม่
-- ถ้าฐานสำรองคัดลอกบัญชีจากฐานหลัก ให้ IT เลือกว่าจะสร้างที่ฐานใด
-- ต้องมีดัชนีที่ ovst.hn ตรวจด้วย SHOW INDEX FROM ovst (คำถามข้อ 2 ในชุดคำขอ IT)
-- อ่านได้เฉพาะ 3 ตาราง 8 คอลัมน์ อ่านชื่อ เลขบัตร ชื่อยา หรือผลตรวจไม่ได้
CREATE USER 'nyflow_scan_ro'@'<APP_IP>' IDENTIFIED BY '<PASSWORD>' WITH MAX_USER_CONNECTIONS 4;
GRANT SELECT (vn,hn,vstdttm,cln) ON `<DB>`.ovst TO 'nyflow_scan_ro'@'<APP_IP>';
GRANT SELECT (vn,prscno) ON `<DB>`.prsc TO 'nyflow_scan_ro'@'<APP_IP>';
GRANT SELECT (prscno,prtdttm) ON `<DB>`.prscpoint TO 'nyflow_scan_ro'@'<APP_IP>';
