CREATE TABLE ovstdr(id int primary key auto_increment,vn int,dct varchar(5),srvdttm datetime,key(vn));CREATE TABLE optriage(vn int,triage varchar(1),key(vn));
CREATE TABLE oapp(hn int,vstdate date,fudate date,key(hn));CREATE TABLE q4u_queue(service_point_id int,date_create datetime,datestart datetime,is_cancel char(1),cancelled_at datetime,key(date_create));
CREATE TABLE ipt(ward varchar(2),rgtdate date,dchdate date);CREATE TABLE lbbk(vn int,ln int,approvetime int,key(vn));CREATE TABLE xryrqt(vn int,key(vn));CREATE TABLE xryrgt(vn int,xrytime int,key(vn));
CREATE TABLE prsc(vn int,prscno int,key(vn),key(prscno));CREATE TABLE prscpoint(prscno int,prtdttm datetime,key(prscno));CREATE TABLE rcpt(vn int,rcpttime varchar(4),key(vn));CREATE TABLE dt(vn int,dn int,key(vn));CREATE TABLE dtdx(id int primary key,dn int,dtxtime int,key(dn));
CREATE TABLE demo_numbers AS SELECT seq AS n FROM seq_1_to_60;
CREATE VIEW ovst(vn,hn,vstdttm,cln,ovstost) AS
 SELECT n,n,NOW()-INTERVAL n SECOND,IF(n<=40,'10100','20100'),1 FROM demo_numbers;
INSERT INTO ipt SELECT IF(seq<=30,'02','03'),CURDATE()-INTERVAL 2 DAY,NULL FROM seq_1_to_60;
INSERT INTO optriage SELECT vn,'3' FROM ovst WHERE cln='20100';
INSERT INTO ovstdr(vn,dct,srvdttm) SELECT vn,'TEST',NOW() FROM ovst;
INSERT INTO prsc VALUES(12,12001);
INSERT INTO prscpoint VALUES(12001,NOW()-INTERVAL 5 MINUTE);
