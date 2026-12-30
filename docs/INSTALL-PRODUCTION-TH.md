# คู่มือติดตั้ง NYFlow Suite สำหรับใช้งานจริง (Production)

สำหรับฝ่าย IT โรงพยาบาลน้ำยืน (รุ่น `v1.2.0-rc.10` ขึ้นไป)

> **รุ่นทดลอง:** `v1.2.0-rc.10` ทดสอบด้วยข้อมูลสมมติเท่านั้น ยังไม่ได้ลองกับฐานสำรอง HiWin จริง

> **สำคัญ:** เอกสารนี้สำหรับการติดตั้งใหม่บนเซิร์ฟเวอร์จริง (ไม่มีข้อมูลสมมติ) แนะนำให้ติดตั้งบนเซิร์ฟเวอร์ใหม่หรือโฟลเดอร์ใหม่ และเก็บระบบทดสอบเดิมไว้จนกว่าจะตรวจรับผ่านครบทุกข้อตาม [`GO-LIVE-CHECKLIST-TH.md`](GO-LIVE-CHECKLIST-TH.md)

---

## 1. ความต้องการของระบบ

| รายการ | ข้อกำหนดขั้นต่ำ |
|---|---|
| ระบบปฏิบัติการ | Linux (แนะนำ Ubuntu Server 22.04 / 24.04 LTS, `amd64`) |
| ซอฟต์แวร์ | Docker Engine + Docker Compose v2 (รองรับ `depends_on.required`), Git, OpenSSL, Python 3.9+ |
| เครือข่าย | IP คงที่ในวง LAN โรงพยาบาล, เข้าถึงฐานสำรอง HiWin พอร์ต `3306` ได้ |
| ที่เก็บสำรองนอกเครื่อง | โฟลเดอร์จากเครื่องอื่น (SMB/NFS) ที่ mount ไว้ถาวรในเซิร์ฟเวอร์นี้ |
| เวลาเครื่อง | เปิด NTP ให้เวลาตรงกับฐาน HiWin (ห้ามปล่อยให้เครื่องหลับ/พักหน้าจอ) |

### พอร์ตที่ใช้งาน

| พอร์ต | บริการ | การเข้าถึงที่แนะนำ |
|---|---|---|
| `443` (`HTTPS_LINK_PORT`) | NYFlow Link (หน้า ER และห้องบัตร) | เปิดเฉพาะ IP เครื่อง ER / ห้องบัตร / เครื่องต่อตัวอ่านบัตร |
| `8444` (`HTTPS_SERVER_PORT`) | NYFlow Insight (Dashboard) | เปิดเฉพาะวง LAN ภายใน รพ. |
| `8087` หรือ `8080` (`SCAN_PORT`) | ตัวรับสแกนกล่องห้องยา / ER | ค่าเริ่มต้นปิดที่ `127.0.0.1` — เปิดเฉพาะเมื่อใช้กล่องสแกน และตั้ง Firewall รับเฉพาะ IP กล่องกับจอ |
| `8095` (`NOTIFY_PORT`) | NYFlow Notify (ตั้งค่าแจ้งเตือน) | เปิดเฉพาะ `127.0.0.1` เข้าผ่าน SSH Tunnel เท่านั้น |

---

## 2. เตรียมบัญชีอ่านอย่างเดียวบนฐานสำรอง HiWin

NYFlow Suite ใช้บัญชีอ่านอย่างเดียวบัญชีเดียวชื่อ **`nyflow`** ร่วมกันทั้ง 3 ส่วน (Insight, ตัวรับสแกน, Link) เพื่อลดภาระการดูแล โดยจำกัดสิทธิ์เฉพาะ `SELECT` รายคอลัมน์ที่จำเป็น (14 ตาราง) และไม่ให้อ่านชื่อ-สกุล เลขบัตรประชาชน ที่อยู่ ชื่อยา หรือผลตรวจ

1. เปิดไฟล์ [`nyflow-insight/sql/create-user.sql`](../nyflow-insight/sql/create-user.sql)
2. แทนค่า 3 จุด:
   - `<DB>` ชื่อฐานข้อมูล HiWin
   - `<APP_IP>` IP ของเซิร์ฟเวอร์ NYFlow (ห้ามใช้ `%` บนเครื่องจริง)
   - `<PASSWORD>` รหัสผ่านที่ตั้งใหม่
3. รันบนฐานสำรอง HiWin (หรือฐานหลักหากฐานสำรองคัดลอกบัญชีตามอัตโนมัติ)
4. ตรวจว่าตาราง `ovst` มีดัชนีคอลัมน์ `hn` เพื่อไม่ให้การค้นหาช้า:
   ```sql
   SHOW INDEX FROM ovst WHERE Column_name = 'hn';
   ```
5. (ทางเลือก) หากต้องการให้ Dashboard แสดงสถานะความล่าช้าของฐานสำรอง (`replica lag`) ให้เพิ่มสิทธิ์ดูสถานะการคัดลอก (แก้ข้อมูลไม่ได้):
   - MySQL 8: `GRANT REPLICATION CLIENT ON *.* TO 'nyflow'@'<APP_IP>';`
   - MariaDB 10.5+: `GRANT SLAVE MONITOR ON *.* TO 'nyflow'@'<APP_IP>';`

### เครื่องที่ติดตั้งไว้ก่อน `v1.2.0-rc.1`: เพิ่มสิทธิ์อ่านสำหรับหน้า Journey

ไม่บังคับ ถ้ายังไม่เพิ่ม ระบบยังทำงานได้ แต่หน้า Journey จะใช้โหมดสิทธิ์พื้นฐาน ซึ่งไม่มีเวลาซักประวัติ เวลาแพทย์ตรวจเสร็จ และเวลาแล็บกับเอกซเรย์บางช่วง ต้องเพิ่มให้ครบทั้ง 3 บรรทัด หน้านี้จึงจะแสดงครบ

ให้ผู้ดูแลฐานข้อมูลแทนค่า `<DB>` กับ `<APP_IP>` ให้ตรงกับบัญชีเดิม แล้วรันบนฐานเดียวกับที่สร้างบัญชีไว้ รหัสผ่านและสิทธิ์เดิมไม่เปลี่ยน:

```sql
GRANT SELECT (vn,hn,vstdttm,cln,ovstost,nrxtime,drxtime) ON `<DB>`.ovst TO 'nyflow'@'<APP_IP>';
GRANT SELECT (vn,ln,senddate,sendtime,srvdate,srvtime,approvedate,approvetime) ON `<DB>`.lbbk TO 'nyflow'@'<APP_IP>';
GRANT SELECT (vn,rqttime) ON `<DB>`.xryrqt TO 'nyflow'@'<APP_IP>';
```

ไม่ต้องแก้ `.env` ระบบจะใช้สิทธิ์ใหม่ในการดึงข้อมูลรอบถัดไป

ถ้าสร้างบัญชีด้วยไฟล์ของ v1.2.0-rc.1 บัญชีจะมีสิทธิ์อ่านตารางรายชื่อคลินิก `cln` ซึ่งระบบไม่ได้ใช้ ตรวจด้วย `SHOW GRANTS` ถ้ามีให้ถอนได้ (ไม่บังคับ):

```sql
REVOKE SELECT ON `<DB>`.cln FROM 'nyflow'@'<APP_IP>';
```

---

## 3. ดึงโค้ดจาก GitHub ด้วย Deploy Key (Read-only)

วิธีนี้ช่วยให้ IT อัปเดตรุ่นใหม่ในอนาคตด้วยคำสั่ง `./update.sh <tag>` โดยไม่ต้องใช้รหัสผ่านส่วนตัว และเซิร์ฟเวอร์ไม่มีสิทธิ์แก้โค้ดกลับขึ้น GitHub

```bash
# 1. สร้าง SSH Key เฉพาะเครื่องนี้ (ทำครั้งเดียว)
ssh-keygen -t ed25519 -f ~/.ssh/nyflow_deploy -N "" -C "nyflow-prod-deploy"
cat ~/.ssh/nyflow_deploy.pub
# นำข้อความที่แสดงไปเพิ่มที่ GitHub -> Repo -> Settings -> Deploy keys (ไม่ต้องติ๊ก Allow write access)

# 2. โคลนระบบลง /opt/nyflow-suite และเลือก tag รุ่นที่ต้องการ
GIT_SSH_COMMAND="ssh -i ~/.ssh/nyflow_deploy" git clone git@github.com:NYCareOS/nyflow-server.git /opt/nyflow-suite
cd /opt/nyflow-suite
git config core.sshCommand "ssh -i ~/.ssh/nyflow_deploy"
git checkout v1.2.0-rc.10
```

*(กรณีเซิร์ฟเวอร์ไม่มีอินเทอร์เน็ต ให้ดูหัวข้อ "ติดตั้งหรืออัปเดตเครื่องที่ไม่มีอินเทอร์เน็ต" ใน [`README.md`](../README.md))*

---

## 4. สร้างและกรอกไฟล์ `.env`

1. สร้างไฟล์ `.env` สำหรับ Production (สิทธิ์ไฟล์เป็น `600` อัตโนมัติ ไม่มีข้อมูลสมมติ):
   ```bash
   python3 setup.py --production
   ```
2. แก้ไขไฟล์ด้วย `nano .env` แล้วกรอก **6 ค่าในส่วนที่ 1**:

   | ค่า | รายละเอียด |
   |---|---|
   | `DB_HOST` | IP ของฐานสำรอง HiWin |
   | `DB_NAME` | ชื่อฐานข้อมูล HiWin |
   | `DB_PASSWORD` | รหัสผ่านของบัญชี `nyflow` (ใส่ในเครื่องหมาย `'...'`) |
   | `WARDS` | รหัสหอผู้ป่วย:ชื่อ:จำนวนเตียง คั่นด้วย `,` เช่น `'02:อายุรกรรม:40,03:ศัลยกรรม:40'` |
   | `HTTPS_HOST` | Domain หรือ IP ของเซิร์ฟเวอร์ NYFlow ที่เครื่องหน้างานใช้เปิด (ไม่ใส่ `https://`) |
   | `LINK_ALLOWED_IPS` | IP ของเครื่อง ER, ห้องบัตร และเครื่องที่ต่อเครื่องอ่านบัตร คั่นด้วย `,` (ใส่ CIDR เช่น `192.168.10.0/28` ได้) |

3. **กรณีใช้กล่องสแกนห้องยา / ER ผ่าน LAN** ให้เพิ่มค่าเหล่านี้ต่อท้าย `.env`:
   ```env
   SCAN_BIND=<IP-เซิร์ฟเวอร์-NYFlow>
   SCAN_PORT=8087        # หรือ 8080 หากพอร์ต 8080 ว่างและตรงกับค่าในกล่องสแกน
   SCAN_ADMINS=it:<รหัสผ่านอย่างน้อย12ตัว>
   ```
   *(เมื่อตั้ง `SCAN_ADMINS` แล้ว สามารถเพิ่ม/จัดการกล่องสแกนจากหน้าเว็บ `/boxes` ได้เลย โดยไม่ต้องแก้ `.env` ซ้ำ)*

4. **กรณีใช้ใบรับรอง HTTPS ของโรงพยาบาลเอง** ให้วางไฟล์ไว้ที่ `https/certs/cert.pem` และ `https/certs/key.pem` แล้วเพิ่ม `HTTPS_TLS=files` ใน `.env` (ถ้าเว้นไว้ ระบบจะออกใบรับรองจาก NYFlow Internal CA ให้อัตโนมัติ)

5. **กรณีต้องการปุ่มเลือกเตียงที่หน้าคัดกรอง ER** ให้เพิ่มรายชื่อเตียงจริงใน `.env` เว้นไว้คือไม่แสดงปุ่ม ห้ามใส่ชื่อผู้ป่วยหรือ HN:
   ```env
   LINK_ER_BEDS='กู้ชีพ 1,เตียง 1,เตียง 2,รถเข็น 1'
   ```

---

## 5. ตรวจสอบก่อนเปิดระบบ (Pre-flight Check)

รันคำสั่งต่อไปนี้ทีละขั้น ต้องผ่านครบทุกข้อก่อนเปิดใช้งาน:

```bash
# 1. ตรวจว่ากรอกค่าครบแล้ว
python3 setup.py

# 2. Build container images
docker compose build

# 3. ตรวจความปลอดภัยของค่าตั้งค่า Link (ต้องผ่าน exit 0)
docker compose run --rm --no-deps link-app --check-config

# 4. ตรวจสิทธิ์อ่านอย่างเดียวของบัญชี nyflow บน HiWin (ตรวจ SHOW GRANTS + ตาราง ovst + ดัชนี hn)
docker compose run --rm --no-deps link-app --check-hiwin

# 5. ตรวจการดึงยอดรวมของ Insight ด้วยช่วงวันที่ผ่านมา (ไม่เกิน 31 วัน)
docker compose run --rm --no-deps server --check 2026-12-01 2026-12-07

# 6. (ถ้าเปิดใช้กล่องสแกน) ตรวจสิทธิ์จับคู่สแกน
docker compose run --rm --no-deps server --check-scan
```

---

## 6. เปิดระบบและตั้งค่าขั้นสุดท้าย

```bash
# 1. เปิดบริการทั้งหมด (6 บริการ: server, link-db, link-app, notify-db, notify, https)
docker compose up -d
docker compose ps   # รอจนทุกบริการขึ้น healthy

# 2. เพิ่มหัวหน้าเวร ER คนแรก (ก่อนมีหัวหน้าเวร ER จะบันทึกคัดกรองไม่ได้)
docker compose exec link-app python staff.py add <รหัสเจ้าหน้าที่> "<ชื่อ-สกุล>" --supervisor
# ระบบจะแสดง PIN ชั่วคราวครั้งเดียว ให้หัวหน้าเวรล็อกอินแล้วเปลี่ยน PIN ทันที

# 3. ตั้งสำรองรายวัน (02:15 น. เวลาไทย)
./backup.sh --install-cron

# 4. ตั้งสำเนานอกเครื่องแบบเข้ารหัส (ดูรายละเอียดใน docs/BACKUP-RESTORE-TH.md)
# ตั้งค่า BACKUP_OFFSITE_DIR ใน .env แล้วสร้างกุญแจเก็บไว้ใน USB แยกนอกเครื่อง

# 5. ตรวจสุขภาพระบบทั้งหมด
./status.sh
```

### ติดตั้ง Root CA บนเครื่องหน้างาน (เฉพาะกรณีใช้ `HTTPS_TLS=internal`)

คัดลอกไฟล์ `root.crt` จากเซิร์ฟเวอร์ไปติดตั้งใน Trusted Root Certification Authorities ของเครื่อง ER, ห้องบัตร และเครื่องที่เปิด Dashboard:

```bash
docker compose cp https:/data/caddy/pki/authorities/local/root.crt ./nyflow-root-ca.crt
```

### เปิดหน้าตั้งค่า Notify อย่างปลอดภัย

Notify เปิดเฉพาะ `127.0.0.1:8095` บนเซิร์ฟเวอร์เท่านั้น หาก IT ต้องการเปิดจากเครื่องทำงาน ให้ใช้ SSH Tunnel:

```bash
python3 notify-tunnel.py <user>@<IP-เซิร์ฟเวอร์-NYFlow>
```

---

## 7. การอัปเดตและถอยรุ่นในอนาคต

```bash
# อัปเดตไปยังรุ่นที่ผ่านการทดสอบแล้ว (สคริปต์จะสำรองข้อมูลก่อนอัปเดตอัตโนมัติ)
./update.sh v1.2.0-rc.10

# ตรวจหลังอัปเดต
./status.sh
```

หากมีปัญหาหลังอัปเดต ดูขั้นตอนกู้คืนและถอยรุ่นใน [`BACKUP-RESTORE-TH.md`](BACKUP-RESTORE-TH.md)
