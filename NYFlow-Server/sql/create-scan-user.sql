-- สร้างบัญชีอ่านอย่างเดียวสำหรับจับคู่สแกนห้องยา/ER (แยกจาก nyflow_ro ซึ่งใช้ดึงยอดรวมเท่านั้น)
-- บัญชีนี้ค้นรายบุคคลด้วย HN จึงต้องให้ผู้มีอำนาจของ รพ. รับรองก่อนสร้าง
-- แก้ 3 ค่าก่อนรัน: <DB> ชื่อฐานสำรอง, <APP_IP> IP เครื่องกลาง, <PASSWORD> รหัสใหม่ (ห้ามซ้ำกับ nyflow_ro)
-- ถ้าฐานสำรองคัดลอกบัญชีจากฐานหลัก ให้ IT เลือกว่าจะสร้างที่ฐานใด
-- ต้องมีดัชนีที่ ovst.hn ตรวจด้วย SHOW INDEX FROM ovst (คำถามข้อ 2 ในชุดคำขอ IT)
-- อ่านได้เฉพาะ 3 ตาราง 8 คอลัมน์ อ่านชื่อ เลขบัตร ชื่อยา หรือผลตรวจไม่ได้
CREATE USER 'nyflow_scan_ro'@'<APP_IP>' IDENTIFIED BY '<PASSWORD>' WITH MAX_USER_CONNECTIONS 2;
GRANT SELECT (vn,hn,vstdttm,cln) ON `<DB>`.ovst TO 'nyflow_scan_ro'@'<APP_IP>';
GRANT SELECT (vn,prscno) ON `<DB>`.prsc TO 'nyflow_scan_ro'@'<APP_IP>';
GRANT SELECT (prscno,prtdttm) ON `<DB>`.prscpoint TO 'nyflow_scan_ro'@'<APP_IP>';
