-- สร้างบัญชีอ่านอย่างเดียวของ NYFlow (ผู้ดูแลฐานข้อมูลเป็นคนรัน)
-- แก้ 3 ค่าก่อนรัน: <DB> ชื่อฐาน, <APP_IP> IP เครื่องกลาง, <PASSWORD> รหัสใหม่
-- ให้สิทธิ์เฉพาะคอลัมน์ที่ใช้ บัญชีนี้จึงอ่านชื่อ ที่อยู่ เลขบัตร หรือผลตรวจไม่ได้
-- ถ้าฐานสำรองคัดลอกบัญชีจากฐานหลัก ให้ IT เลือกว่าจะสร้างที่ฐานใด
CREATE USER 'nyflow_ro'@'<APP_IP>' IDENTIFIED BY '<PASSWORD>';
GRANT SELECT (vn,hn,vstdttm,cln,ovstost) ON `<DB>`.ovst TO 'nyflow_ro'@'<APP_IP>';
GRANT SELECT (vn,dct,srvdttm) ON `<DB>`.ovstdr TO 'nyflow_ro'@'<APP_IP>';
GRANT SELECT (vn,triage) ON `<DB>`.optriage TO 'nyflow_ro'@'<APP_IP>';
GRANT SELECT (hn,vstdate,fudate) ON `<DB>`.oapp TO 'nyflow_ro'@'<APP_IP>';
GRANT SELECT (service_point_id,date_create,datestart,is_cancel,cancelled_at) ON `<DB>`.q4u_queue TO 'nyflow_ro'@'<APP_IP>';
GRANT SELECT (ward,rgtdate,dchdate) ON `<DB>`.ipt TO 'nyflow_ro'@'<APP_IP>';
GRANT SELECT (vn,ln,approvetime) ON `<DB>`.lbbk TO 'nyflow_ro'@'<APP_IP>';
GRANT SELECT (vn) ON `<DB>`.xryrqt TO 'nyflow_ro'@'<APP_IP>';
GRANT SELECT (vn,xrytime) ON `<DB>`.xryrgt TO 'nyflow_ro'@'<APP_IP>';
GRANT SELECT (vn,prscno) ON `<DB>`.prsc TO 'nyflow_ro'@'<APP_IP>';
GRANT SELECT (prscno,prtdttm) ON `<DB>`.prscpoint TO 'nyflow_ro'@'<APP_IP>';
GRANT SELECT (vn,rcpttime) ON `<DB>`.rcpt TO 'nyflow_ro'@'<APP_IP>';
GRANT SELECT (vn,dn) ON `<DB>`.dt TO 'nyflow_ro'@'<APP_IP>';
GRANT SELECT (id,dn,dtxtime) ON `<DB>`.dtdx TO 'nyflow_ro'@'<APP_IP>';
