-- สร้างบัญชีอ่านอย่างเดียวบัญชีเดียวของ NYFlow Suite (nyflow) สำหรับ Insight + ตัวรับสแกนห้องยา/ER + Link
-- ผู้ดูแลฐานข้อมูลเป็นคนรันบนฐานสำรอง HiWin (หรือฐานหลักหากคัดลอกบัญชีมาฐานสำรอง)
-- แก้ 3 ค่าก่อนรัน: <DB> ชื่อฐาน, <APP_IP> IP เซิร์ฟเวอร์ NYFlow, <PASSWORD> รหัสผ่านใหม่
-- ให้สิทธิ์เฉพาะ SELECT รายคอลัมน์ที่ใช้ (15 ตาราง) อ่านชื่อ-สกุล เลขบัตรประชาชน ที่อยู่ ชื่อยา หรือผลตรวจไม่ได้
-- จำกัดการเชื่อมต่อพร้อมกันไม่เกิน 8 ช่อง เพื่อไม่กระทบฐานสำรอง
CREATE USER 'nyflow'@'<APP_IP>' IDENTIFIED BY '<PASSWORD>' WITH MAX_USER_CONNECTIONS 8;
GRANT SELECT (vn,hn,vstdttm,cln,ovstost,nrxtime,drxtime) ON `<DB>`.ovst TO 'nyflow'@'<APP_IP>';
GRANT SELECT (vn,dct,srvdttm) ON `<DB>`.ovstdr TO 'nyflow'@'<APP_IP>';
GRANT SELECT (vn,triage) ON `<DB>`.optriage TO 'nyflow'@'<APP_IP>';
GRANT SELECT (hn,vstdate,fudate) ON `<DB>`.oapp TO 'nyflow'@'<APP_IP>';
GRANT SELECT (service_point_id,date_create,datestart,is_cancel,cancelled_at) ON `<DB>`.q4u_queue TO 'nyflow'@'<APP_IP>';
GRANT SELECT (ward,rgtdate,dchdate) ON `<DB>`.ipt TO 'nyflow'@'<APP_IP>';
GRANT SELECT (vn,ln,senddate,sendtime,srvdate,srvtime,approvedate,approvetime) ON `<DB>`.lbbk TO 'nyflow'@'<APP_IP>';
GRANT SELECT (vn,rqttime) ON `<DB>`.xryrqt TO 'nyflow'@'<APP_IP>';
GRANT SELECT (vn,xrytime) ON `<DB>`.xryrgt TO 'nyflow'@'<APP_IP>';
GRANT SELECT (vn,prscno) ON `<DB>`.prsc TO 'nyflow'@'<APP_IP>';
GRANT SELECT (prscno,prtdttm) ON `<DB>`.prscpoint TO 'nyflow'@'<APP_IP>';
GRANT SELECT (vn,rcpttime) ON `<DB>`.rcpt TO 'nyflow'@'<APP_IP>';
GRANT SELECT (vn,dn) ON `<DB>`.dt TO 'nyflow'@'<APP_IP>';
GRANT SELECT (id,dn,dtxtime) ON `<DB>`.dtdx TO 'nyflow'@'<APP_IP>';
GRANT SELECT ON `<DB>`.cln TO 'nyflow'@'<APP_IP>';
