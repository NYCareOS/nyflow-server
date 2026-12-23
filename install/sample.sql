CREATE TABLE ovstdr(id int primary key auto_increment,vn int,dct varchar(5),srvdttm datetime,key(vn));CREATE TABLE optriage(vn int,triage varchar(1),key(vn));
CREATE TABLE oapp(hn int,vstdate date,fudate date,key(hn));CREATE TABLE q4u_queue(service_point_id int,date_create datetime,datestart datetime,is_cancel char(1),cancelled_at datetime,key(date_create));
CREATE TABLE ipt(ward varchar(2),rgtdate date,dchdate date);CREATE TABLE lbbk(vn int,ln int,senddate date,sendtime int,srvdate date,srvtime int,approvedate date,approvetime varchar(4),key(vn));CREATE TABLE xryrqt(vn int,rqttime int,key(vn));CREATE TABLE xryrgt(vn int,xrytime int,key(vn));
CREATE TABLE prsc(vn int,prscno int,key(vn),key(prscno));CREATE TABLE prscpoint(prscno int,prtdttm datetime,key(prscno));CREATE TABLE rcpt(vn int,rcpttime varchar(4),key(vn));CREATE TABLE dt(vn int,dn int,key(vn));CREATE TABLE dtdx(id int primary key,dn int,dtxtime int,key(dn));
CREATE TABLE cln(cln varchar(10) primary key,namecln varchar(100));
INSERT INTO cln VALUES('10100','OPD ทั่วไป'),('20100','ฉุกเฉิน ER'),('c0100','คลินิกพิเศษ NCD');
CREATE TABLE demo_numbers AS SELECT seq AS n FROM seq_1_to_60;
CREATE VIEW ovst(vn,hn,vstdttm,cln,ovstost,nrxtime,drxtime) AS
 SELECT n,n,NOW()-INTERVAL (60 + n) MINUTE,IF(n<=40,'10100','20100'),1,
  CAST(DATE_FORMAT(NOW()-INTERVAL (45 + (n % 10)) MINUTE,'%H%i') AS UNSIGNED),
  CAST(DATE_FORMAT(NOW()-INTERVAL (10 + (n % 8)) MINUTE,'%H%i') AS UNSIGNED)
 FROM demo_numbers;
INSERT INTO ipt SELECT IF(seq<=30,'02','03'),CURDATE()-INTERVAL 2 DAY,NULL FROM seq_1_to_60;
INSERT INTO optriage SELECT vn,'3' FROM ovst WHERE cln='20100';
INSERT INTO ovstdr(vn,dct,srvdttm) SELECT vn,'TEST',NOW() FROM ovst;
INSERT INTO lbbk(vn,ln,senddate,sendtime,srvdate,srvtime,approvedate,approvetime)
 SELECT n, 1000+n, CURDATE(),
  CAST(DATE_FORMAT(NOW()-INTERVAL 45 MINUTE,'%H%i') AS UNSIGNED),
  CURDATE(),
  CAST(DATE_FORMAT(NOW()-INTERVAL IF(n<=6,22,42) MINUTE,'%H%i') AS UNSIGNED),
  CURDATE(),
  DATE_FORMAT(NOW()-INTERVAL 20 MINUTE,'%H%i')
 FROM demo_numbers WHERE n<=12;
INSERT INTO xryrqt(vn,rqttime)
 SELECT n, CAST(DATE_FORMAT(NOW()-INTERVAL 38 MINUTE,'%H%i') AS UNSIGNED)
 FROM demo_numbers WHERE n BETWEEN 9 AND 16;
INSERT INTO xryrgt(vn,xrytime)
 SELECT n, CAST(DATE_FORMAT(NOW()-INTERVAL 22 MINUTE,'%H%i') AS UNSIGNED)
 FROM demo_numbers WHERE n BETWEEN 9 AND 16;
INSERT INTO prsc VALUES(12,12001);
INSERT INTO prscpoint VALUES(12001,NOW()-INTERVAL 5 MINUTE);
