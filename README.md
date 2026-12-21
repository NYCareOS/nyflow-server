# NYFlow • ชุดติดตั้งรวมสำหรับทดสอบ

ติดตั้งบนเครื่องใหม่ด้วยข้อมูลสมมติเท่านั้น มี Server 1.1, Link รุ่น ESI และ Notify Phase 2 แยกฐานและสิทธิ์กัน ไม่มี opd-timer และไม่ย้ายข้อมูลจากระบบเดิม

## เริ่มใช้งาน

ใช้ Docker พร้อม Compose รุ่นที่รองรับ depends_on.required, Git และ Python 3.9 ขึ้นไป เครื่องต้องดาวน์โหลดอิมเมจและแพ็กเกจได้ในการติดตั้งครั้งแรก

### วิธีที่แนะนำสำหรับฝ่าย IT: ดึงตรงจาก GitHub และอัปเดตด้วยคำสั่งเดียว

หากรีโป `NYCareOS/nyflow-server` เป็น Private ให้สร้าง SSH Deploy Key แบบ **Read-only** บนเครื่องเซิร์ฟเวอร์แล้วนำไปเพิ่มใน GitHub → Settings → Deploy keys (ไม่ต้องใช้รหัสผ่านส่วนตัว และไม่สามารถแก้โค้ดย้อนกลับขึ้นรีโปได้)

```sh
# 1. สร้าง SSH key สำหรับเซิร์ฟเวอร์นี้ (ทำครั้งเดียว)
ssh-keygen -t ed25519 -f ~/.ssh/nyflow_deploy -N "" -C "nyflow-server-deploy"
cat ~/.ssh/nyflow_deploy.pub   # นำคีย์สาธารณะนี้ไปวางใน GitHub Deploy Keys (Read-only)

# 2. โคลนชุดติดตั้ง (ทำครั้งเดียว)
GIT_SSH_COMMAND="ssh -i ~/.ssh/nyflow_deploy" git clone git@github.com:NYCareOS/nyflow-server.git /opt/nyflow-suite
cd /opt/nyflow-suite
git config core.sshCommand "ssh -i ~/.ssh/nyflow_deploy"
```

*(หากเป็นเครื่องที่แตกไฟล์ ZIP แทนการโคลน Git ให้เปิดเทอร์มินัลในโฟลเดอร์ NYFlow ที่มี `compose.yaml` แล้วเริ่มที่ขั้นที่ 1 ด้านล่างได้เลย)*

1. รัน `python3 setup.py` (Windows ใช้ `py -3 setup.py`) เพื่อสร้าง `.env` สำหรับเครื่องนี้ หากมีไฟล์แล้วโปรแกรมจะเก็บค่าเดิม
2. เปิด `.env` ในเครื่อง หากพอร์ตชน ให้เปลี่ยน `WEB_PORT`, `SCAN_PORT`, `LINK_PORT` และ `NOTIFY_PORT` ก่อนเริ่ม ใช้ชื่อ `COMPOSE_PROJECT_NAME` ใหม่ที่ไม่ซ้ำกับชุดอื่น ห้ามส่ง `.env` หรือ commit ขึ้น Git
3. รันคำสั่งต่อไปนี้จากโฟลเดอร์เดียวกัน

```sh
docker compose up -d --build
docker compose ps
```

รอให้ทั้ง 6 บริการแสดง healthy หากยังไม่พร้อมให้ตรวจด้วย `docker compose logs --tail=30` เฉพาะในเครื่อง

### การอัปเดตรุ่นใหม่ (ไม่ลบข้อมูลเดิม)

เมื่อมีรุ่นใหม่บน GitHub ให้รันคำสั่งเดียวจากโฟลเดอร์ `/opt/nyflow-suite`:

```sh
./update.sh           # ดึงโค้ดล่าสุดจาก main + รัน SQL migration ใหม่ + รีบิลด์บริการ
./update.sh v1.2.0    # หรือระบุเลขรุ่น (Git tag) เพื่อให้ตรงรุ่นที่ทดสอบแล้ว
./update.sh --skip-pull  # ใช้เมื่อซิงก์ไฟล์เอง/แตก ZIP โดยไม่ผ่าน Git
```

สคริปต์ `update.sh` จะเก็บไฟล์ `.env` และข้อมูลทั้งหมดใน Docker volume ไว้เหมือนเดิม รันเฉพาะไฟล์ SQL migration ใน `nyflow-link/db/init/` ที่ยังไม่เคยรัน แล้วค่อยรีบิลด์และตรวจสถานะ `healthy` ให้อัตโนมัติ

| จุดทดสอบ | ที่อยู่บนเครื่องติดตั้ง | วิธีตรวจ |
|---|---|---|
| Dashboard | http://127.0.0.1:8081 | ชื่อ nyflow ใช้ VIEW_PASSWORD จาก .env ตรวจ /health ว่า data และ scan เป็น ok |
| รับสแกน | 8080 | เปิดให้ทดสอบผ่านเครือข่ายภายในคอนเทนเนอร์เท่านั้นตามค่าเริ่มต้น ตรวจรายชื่อ IP ก่อนใช้จอหรือกล่องภายนอก |
| ผูกบัตร | http://127.0.0.1:8787/ | ทดลองแตะบัตรสมมติ |
| คัดกรอง ER | http://127.0.0.1:8787/triage | แตะบัตรแล้วทดลองเลือก ESI, ผูก HN และจำหน่ายออก |
| จัดการบัตร NFC | http://127.0.0.1:8787/cards | ลงทะเบียนบัตรใหม่ แก้เลข และเปิด/ปิดใช้งานบัตร |
| สรุปเวร ER | http://127.0.0.1:8787/er-summary | ดูยอดรวมรายเวร คัดลอกส่งหัวหน้างาน หรือดาวน์โหลด CSV |
| Notify | http://127.0.0.1:8095/ | ใช้ NOTIFY_ADMIN_TOKEN ของเครื่องนี้ ตรวจ /health ว่า adapter_mode เป็น mock |

หากใช้ VM ให้ส่งต่อพอร์ตผ่าน SSH ที่ได้รับอนุญาต ปรับเลขท้าย URL ตามพอร์ตฝั่งผู้ใช้ หน้า Link เปิดโหมดสาธิตและยังใช้ผู้บันทึกสมมติ จึงไม่ควรเปิดตรงสู่ LAN หรืออินเทอร์เน็ต ห้ามกรอกข้อมูลผู้ป่วยจริง

## เลือกเปิดและหยุด

แก้ COMPOSE_PROFILES ใน .env ก่อนเปิดครั้งแรก หรือใช้ `docker compose down` ขณะที่ค่าเดิมยังอยู่ แล้วจึงเปลี่ยนและสั่ง `docker compose up -d` คำสั่ง down ปกติเก็บข้อมูลใน volume ไว้ ห้ามเติม -v หากต้องการเก็บข้อมูล

- `server,sample,link,notify` เปิดครบพร้อมฐานสมมติ MariaDB
- `server,sample` เปิด Dashboard และตัวรับสแกน
- `link` เปิดห้องบัตรและ ESI พร้อม PostgreSQL ของ Link
- `server,sample,notify` เปิด Dashboard และ Notify โดยไม่เปิด Link
- `notify` เปิดเฉพาะคอนโซลและฐาน Notify ต้นทางข้อมูลจะไม่พร้อมใช้งาน

ใช้ `docker compose restart link-app` เมื่อต้องการเริ่มเฉพาะ Link ใหม่ หรือ `docker compose up -d --build --no-deps notify` หลังเปลี่ยนโค้ด Notify โดยฐานต้องพร้อมแล้ว การสร้างตารางและข้อมูลสมมติทำครั้งแรกบน volume ว่างเท่านั้น เก็บ .env คู่กับ volume อย่างปลอดภัย อย่าเปลี่ยนรหัสฐานในไฟล์เพียงอย่างเดียว

## โปรแกรมบนคอมหน้างาน

- ห้องยาใช้ NYFlow-Server/popup-windows/install-popup.cmd เชื่อมพอร์ต SCAN_PORT ตั้ง RX_SCREEN_IP ให้ตรง IP จอและ RX_ALLOWED_IP ให้ตรงกล่อง แยกกัน หากใช้ข้ามเครื่อง ให้ IT เลือก SCAN_BIND เป็น IP เฉพาะเครือข่ายทดสอบและจำกัดไฟร์วอลล์ก่อนเปิด ค่า 127.0.0.1 ในรายการอนุญาตหมายถึงภายในตัวรับ
- ห้องบัตรหรือ ER ใช้ nyflow-link/windows-bridge/install-bridge.cmd ดู README ในโฟลเดอร์เดียวกัน ตั้ง SERVER_URL ผ่านช่องทางที่ป้องกันไว้ ใช้ BRIDGE_TOKEN จาก .env และตั้ง WORKSTATION_ID ให้ตรงจุดบริการ ER ปิดโหมด Popup ห้องบัตรก่อนเปิดหน้าคัดกรอง
- แจกเฉพาะโฟลเดอร์โปรแกรมที่ต้องใช้ให้แต่ละจุด ไม่แจก .env ทั้งชุด โปรแกรม Windows ต้องติดตั้งบนคอมที่ต่อเครื่องอ่านหรือแสดงป้ายแยกจาก Docker

## การต่อ NYFlow Link (ER / ห้องบัตร) กับฐานสำรอง HiWin แบบ Zero-PII

ค่าเริ่มต้นของ `link-app` ทำงานในโหมดทดสอบ (`LINK_DEMO_MODE=true`, เว้น `LINK_HIWIN_HOST` ว่าง) เมื่อต้องการดึง `VN` วันนี้จากฐานสำรอง HiWin แบบเรียลไทม์ (ไม่ดึงชื่อ-สกุลออกจาก HiWin):

1. ER ใช้บัญชีอ่านอย่างเดียว `nyflow_scan_ro` ร่วมกับห้องยา (สร้างด้วย `NYFlow-Server/sql/create-scan-user.sql` บัญชีนี้อ่าน `ovst`: `vn, hn, vstdttm, cln` ได้อยู่แล้ว และตั้งเพดาน `MAX_USER_CONNECTIONS 4` สำหรับ 2 ระบบ) ถ้าเคยสร้างบัญชีไว้ด้วยเพดาน 2 ให้ IT รัน `ALTER USER 'nyflow_scan_ro'@'<APP_IP>' WITH MAX_USER_CONNECTIONS 4;`
2. ตั้งค่าใน `.env`:
   - `LINK_HIWIN_HOST=` ให้เหมือน `DB_HOST` (ตัวนี้ตัวเดียวคือสวิตช์เปิดใช้)
   - `LINK_HIWIN_PORT`, `LINK_HIWIN_DB`, `LINK_HIWIN_USER`, `LINK_HIWIN_PASSWORD` เว้นว่างได้ ระบบจะใช้ `DB_PORT`, `DB_NAME`, `SCAN_DB_USER`, `SCAN_DB_PASSWORD` แทน
   - ตั้ง `LINK_DEMO_MODE=false` และ `LINK_BIND=<IP-เซิร์ฟเวอร์ในวง รพ.>` เมื่อพร้อมใช้หน้างาน
3. ทดสอบสิทธิ์ก่อนเปิดใช้จริง:
   ```sh
   docker compose run --rm link-app --check-hiwin
   ```
4. สั่งเริ่มบริการใหม่: `docker compose up -d --build link-app`

## ขอบเขต

Notify อ่านยอดรวมจาก Server เท่านั้น กฎเริ่มต้นปิดและทดลองส่งจำลอง ไม่มีการอ่านฐาน Link และไม่มีการส่ง ESI เข้า Dashboard หรือแจ้งเตือนจริง การติดตั้งรวมยังไม่เปิดการเชื่อม HIWIN จริง ฐานตัวอย่างเป็นภาพ ณ เวลาติดตั้ง จึงอาจแสดงข้อมูลเก่าเมื่อเวลาผ่านไป
