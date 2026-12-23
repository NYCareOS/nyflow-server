#!/usr/bin/env bash
# ทดสอบการติดตั้งจริงทั้งชุด: ฐานว่าง, HTTPS, บังคับล็อกอิน, สำรองครบ, สำเนานอกเครื่อง และกู้คืน ใช้ข้อมูลสมมติเท่านั้น
# usage: tests/test_production.sh <โฟลเดอร์สำเนาของระบบที่ลบทิ้งได้> <โฟลเดอร์คนละดิสก์ เช่น tmpfs>
# รันบน Linux ที่มี docker, openssl, curl ใช้พอร์ต 18181-18444 และชื่อโปรเจกต์ nyprodtest แล้วลบเฉพาะชุดนี้ตอนจบ
set -uo pipefail
cd "$1" || exit 2
OFF="$2"; P=nyprodtest
[[ ! -e .env ]] || { echo "โฟลเดอร์นี้มี .env อยู่แล้ว ใช้สำเนาใหม่"; exit 2; }
n=0 bad=0
ok() { n=$((n + 1)); echo "ok   $1"; }
no() { n=$((n + 1)); bad=$((bad + 1)); echo "FAIL $1"; [[ -s /tmp/out ]] && tail -5 /tmp/out | sed 's/^/     /'; }
yes_() { local t="$1"; shift; if "$@" >/tmp/out 2>&1; then ok "$t"; else no "$t"; fi; }
not_() { local t="$1"; shift; if "$@" >/tmp/out 2>&1; then no "$t"; else ok "$t"; fi; }
is() { : >/tmp/out; if [[ "$2" == "$3" ]]; then ok "$1"; else no "$1 (ได้ '$2' ต้องเป็น '$3')"; fi; }
put() { sed -i "s|^$1=.*|$1=$2|" .env; grep -q "^$1=" .env || echo "$1=$2" >> .env; }
dc() { docker compose "$@" </dev/null; }
sql() { dc exec -T link-db psql -U nyflow -d nyflow -Atc "$1"; }
sets() { find backups -maxdepth 1 -name "$1-*" | wc -l; }
cleanup() { dc --profile sample --profile https --profile server --profile link --profile notify down -v --remove-orphans >/dev/null 2>&1; docker rm -f $P-hiwin $P-pc $P-other >/dev/null 2>&1; docker network rm $P-lan >/dev/null 2>&1; }
trap cleanup EXIT

echo "== ติดตั้งใหม่"
not_ "ไม่เลือกแบบติดตั้ง = ไม่สร้าง .env" python3 setup.py
yes_ "สร้าง .env แบบ production" python3 setup.py --production
not_ "ยังไม่กรอก = ตรวจไม่ผ่าน" python3 setup.py
is "มี 6 ค่าให้กรอก" "$(tr ',' '\n' </tmp/out | grep -c '[A-Z]_\|WARDS')" 6
put COMPOSE_PROJECT_NAME $P; put DB_HOST $P-hiwin; put DB_NAME synthetic; put DB_USER reader
put DB_PASSWORD abc123; put WARDS "'02:DEMO A:40'"; put HTTPS_HOST nyflow.test
put LINK_ALLOWED_IPS 10.213.0.10; put HTTPS_BIND 127.0.0.1
for kv in WEB_PORT=18181 SCAN_PORT=18182 LINK_PORT=18183 NOTIFY_PORT=18184 HTTPS_LINK_PORT=18443 HTTPS_SERVER_PORT=18444; do put "${kv%=*}" "${kv#*=}"; done
yes_ "กรอกครบ = ตรวจผ่าน" python3 setup.py
yes_ "build" dc build -q
docker build -q -t $P-hiwin:t install >/dev/null
dc up -d link-db notify-db >/tmp/out 2>&1
docker network create --subnet 10.213.0.0/24 $P-lan >/dev/null
docker run -d --name $P-hiwin --network $P-lan -e MARIADB_ROOT_PASSWORD=x -e MARIADB_DATABASE=synthetic -e READ_PASS=abc123 -e SCAN_PASS=def456 $P-hiwin:t >/dev/null
yes_ "เปิดทั้งชุด" dc up -d
for net in insight link-web; do docker network connect ${P}_$net $P-hiwin; done
docker network connect --ip 10.213.0.20 $P-lan "$(dc ps -q https)"
docker run -d --name $P-pc --network $P-lan --ip 10.213.0.10 --add-host nyflow.test:10.213.0.20 --entrypoint sleep python:3.12-slim 3600 >/dev/null
docker run -d --name $P-other --network $P-lan --ip 10.213.0.11 --add-host nyflow.test:10.213.0.20 --entrypoint sleep python:3.12-slim 3600 >/dev/null
for _ in $(seq 60); do [[ "$(dc ps --format '{{.Health}}' | grep -c '^healthy')" == 6 ]] && break; sleep 2; done
is "ทุกบริการ healthy" "$(dc ps --format '{{.Health}}' | grep -c '^healthy')" 6
is "ฐานใหม่ไม่มีผู้ป่วย visit บัตร หรือเคสสมมติ" "$(sql 'select (select count(*) from app.his_patient)+(select count(*) from app.his_visit)+(select count(*) from app.nfc_card)+(select count(*) from app.encounter)')" 0
is "มีบัญชีผู้บันทึกของห้องบัตร และไม่มีคำว่าทดสอบ" "$(sql "select display_name from app.app_user where id='00000000-0000-4000-8000-000000000001'")" "เจ้าหน้าที่ห้องบัตร"

dc restart server >/dev/null 2>&1; sleep 8
# stale = อ่านได้ แต่ข้อมูลสมมติของวันนี้หยุดเดินแล้ว
is "Server อ่าน HiWin จำลองที่อยู่นอกชุดได้" "$(dc exec -T server node -e 'fetch("http://127.0.0.1:8080/health").then(r=>r.json()).then(j=>console.log(["ok","stale"].includes(j.data)))')" true
yes_ "Link อ่าน HiWin จำลองด้วยบัญชีเดียวที่กรอกครั้งเดียว" dc run --rm --no-deps -T link-app --check-hiwin
not_ "Link ปฏิเสธบัญชีที่มีสิทธิ์เขียน (root)" dc run --rm --no-deps -T -e LINK_HIWIN_USER=root -e LINK_HIWIN_PASSWORD=x link-app --check-hiwin
yes_ "ตัวรับสแกนใช้บัญชีเดียวกับ Insight ได้" dc run --rm --no-deps -T -e SCAN_ADMINS="admin:testpassword123" server --check-scan

echo "== HTTPS และล็อกอิน"
dc cp https:/data/caddy/pki/authorities/local/root.crt /tmp/root.crt >/dev/null 2>&1
for c in $P-pc $P-other; do docker cp /tmp/root.crt $c:/root.crt >/dev/null 2>&1; done
cat >/tmp/c.py <<'PY'
import http.client, ssl, sys, urllib.parse
u, *rest = sys.argv[1:]
h = dict(x.split("=", 1) for x in rest if not x.startswith("body=")); body = next((x[5:] for x in rest if x.startswith("body=")), None)
p = urllib.parse.urlparse(u)
c = http.client.HTTPSConnection(p.hostname, p.port, timeout=10, context=ssl.create_default_context(cafile="/root.crt")) if p.scheme == "https" else http.client.HTTPConnection(p.hostname, p.port, timeout=10)
c.request("POST" if body is not None else "GET", p.path or "/", body, h)
r = c.getresponse()
print(r.status, r.getheader("Set-Cookie") or "", r.getheader("Content-Type"))
if "event-stream" in (r.getheader("Content-Type") or ""): print(r.fp.readline().decode().strip()[:60] or "blank")
elif r.status != 200: print(r.read(300).decode("utf8", "replace"))
PY
for c in $P-pc $P-other; do docker cp /tmp/c.py $c:/c.py >/dev/null; done
pc() { docker exec $P-pc python /c.py "$@"; }
other() { docker exec $P-other python /c.py "$@"; }
code() { "$@" 2>&1 | head -1 | cut -d' ' -f1; }
L=https://nyflow.test:8443 S=https://nyflow.test:8444
ER="$(sed -n 's/^LINK_CODE_ER=//p' .env)"
is "เครื่องที่อนุญาต เปิดหน้าล็อกอินผ่าน HTTPS และใบรับรองตรวจผ่าน" "$(code pc $L/login)" 200
is "ไม่ล็อกอิน = ถูกพาไปหน้าล็อกอิน" "$(code pc $L/triage)" 303
is "เครื่องนอกรายการถูกปฏิเสธ แม้ปลอม IP" "$(code other $L/login X-Real-IP=10.213.0.10 X-Forwarded-For=10.213.0.10 X-NYFlow-Gateway=x)" 403
docker network connect ${P}_link-web $P-pc
is "HTTP ตรงเข้า Link ถูกปฏิเสธ" "$(code pc http://link-app:8787/login X-Real-IP=10.213.0.10)" 403
is "health ยังตอบทาง HTTP ให้ตัวเฝ้าระวัง" "$(code pc http://link-app:8787/api/health)" 200
r="$(pc $L/login "body=code=$ER" Content-Type=application/x-www-form-urlencoded | head -1)"
is "ล็อกอินได้ คุกกี้เป็น Secure และ HttpOnly" "$(grep -c '^303 .*HttpOnly.*Secure' <<<"$r")" 1
CK="$(sed -E 's/^303 ([^;]+);.*/\1/' <<<"$r")"
is "เปิดหน้าคัดกรองหลังล็อกอิน" "$(code pc $L/triage "Cookie=$CK")" 200
is "ER บันทึกโดยไม่ล็อกอินรายคนไม่ได้" "$(code pc $L/api/triage/record "Cookie=$CK" Content-Type=application/json 'body={}')" 401
is "สัญญาณแตะบัตรสดผ่าน HTTPS ได้ทันที" "$(pc $L/api/events "Cookie=$CK" | head -1 | grep -c '^200 .*event-stream')" 1
is "Dashboard ผ่าน HTTPS ยังถามรหัส" "$(code pc $S/)" 401

echo "== Link ไม่ยอมเริ่มเมื่อค่าไม่ปลอดภัย"
yes_ "ค่าปัจจุบันผ่าน" dc run --rm --no-deps -T link-app --check-config
for kv in LINK_REQUIRE_HTTPS= LINK_STAFF_LOGIN= LINK_CODE_ER= LINK_ALLOWED_IPS= DEMO_MODE=true; do
  not_ "ไม่เริ่มเมื่อ $kv" dc run --rm --no-deps -T -e "$kv" link-app --check-config
done
not_ "ไม่มีรหัสประจำจุดและไม่ใช่โหมดสาธิต แม้ไม่ต่อ HiWin" dc run --rm --no-deps -T -e LINK_HIWIN_HOST= -e LINK_CODE_ER= -e LINK_CODE_REG= link-app --check-config
yes_ "HiWin จำลองของชุดทดลองยังใช้ HTTP ได้" dc run --rm --no-deps -T -e LINK_HIWIN_HOST=sample -e LINK_REQUIRE_HTTPS= -e LINK_STAFF_LOGIN= link-app --check-config
sql "insert into app.his_patient(hn,title,first_name,last_name) values('000099999','เด็กชาย','ตัวอย่าง','สาม')" >/dev/null
not_ "ไม่เริ่มเมื่อฐานมีผู้ป่วยสมมติของโหมดสาธิต" timeout 20 docker compose run --rm --no-deps -T link-app
is "บอกเหตุผล" "$(grep -c 'ผู้ป่วยสมมติ' /tmp/out)" 1
sql "delete from app.his_patient where hn='000099999'" >/dev/null

echo "== สำรองต้องครบ"
sql "insert into app.nfc_card(uid,label) values('BAC00001','ก่อนสำรอง')" >/dev/null
yes_ "สร้างไฟล์จำลองคิวและรายงาน" dc exec -T server sh -ec 'touch /data/scan-queue.json.test /data/scan-queue.json.tmp-test /data/report-test'
yes_ "สำรองครบ" ./backup.sh
SET="$(ls -1d backups/manual-* | tail -1)"
check_reports() {
  local files
  files=$(tar -tzf "$1/reports.tgz") || return 1
  grep -qx './report-test' <<<"$files" && ! grep -q 'scan-queue[.]json' <<<"$files"
}
yes_ "ไม่มีไฟล์คิวในรายงาน" check_reports "$SET"
is "ครบ 5 ส่วน" "$(sed -n 's/^parts=//p' "$SET/INFO")" "link-db.sql.gz notify-db.sql.gz reports.tgz https.tgz suite.env"
is "ไฟล์เปิดได้เฉพาะเจ้าของ" "$(stat -c %a "$SET" "$SET"/* | sort -u | tr '\n' ' ')" "600 700 "
dc stop notify notify-db >/dev/null 2>&1
b=$(sets manual); not_ "ฐาน Notify ล้ม = สำรองไม่สำเร็จ" ./backup.sh
is "ไม่เก็บชุดที่ไม่ครบ" "$(sets manual) $(find backups -name '.partial*' | wc -l)" "$b 0"
dc start notify-db notify >/dev/null 2>&1; dc stop server >/dev/null 2>&1; sleep 4
yes_ "Server ล้ม แต่ไฟล์รายงานยังสำรองได้" ./backup.sh
yes_ "ไม่มีไฟล์คิวเมื่อ Server หยุด" check_reports "$(ls -1d backups/manual-* | tail -1)"
dc start server >/dev/null 2>&1
(flock 9; sleep 6) 9> backups/.lock & sleep 1
not_ "สั่งสำรองซ้อนกันไม่ได้" ./backup.sh; wait
cp -r "$SET" backups/manual-20200101-000000; (cd backups/manual-20200101-000000; rm notify-db.sql.gz; sed -i '/^parts=/d' INFO; sha256sum link-db.sql.gz reports.tgz > SHA256SUMS)
not_ "ตรวจชุดเก่าที่ขาด Notify = ไม่ผ่าน" ./restore.sh --check backups/manual-20200101-000000
rm -r backups/manual-20200101-000000
yes_ "ซ้อมกู้ชุดที่ครบ" ./restore.sh --check "$SET"

echo "== สำเนานอกเครื่อง"
put BACKUP_OFFSITE_DIR "$PWD/samedisk"; mkdir samedisk
mkdir -p /tmp/usb; yes_ "สร้างกุญแจ" bash -c 'printf "test-pass\ntest-pass\n" | setsid -w script -qec "./offsite.sh --keygen /tmp/usb" /dev/null'
KEY="$(ls /tmp/usb/*.key)"
is "กุญแจถูกเข้ารหัสและไม่อยู่ในระบบ" "$(grep -c 'BEGIN ENCRYPTED PRIVATE KEY' "$KEY") $(find . -name '*.key' -not -path './node_modules/*' | wc -l)" "1 0"
d=$(sets daily); not_ "ปลายทางอยู่ดิสก์เดียวกัน (mount หลุด) = ล้ม" ./backup.sh daily
is "ชุดในเครื่องยังอยู่ และไม่มีอะไรเขียนลงปลายทาง" "$(sets daily) $(ls -A samedisk | wc -l)" "$((d + 1)) 0"
put BACKUP_OFFSITE_DIR "$OFF"; put BACKUP_OFFSITE_KEEP 2
for i in 1 2 3; do sleep 1; yes_ "สำรองรายวันพร้อมสำเนานอกเครื่อง ครั้งที่ $i" ./backup.sh daily; done
is "เก็บสำเนาตามจำนวนที่ตั้ง" "$(ls "$OFF" | grep -c '\.cms$')" 2
C="$OFF/$(ls "$OFF" | grep '\.cms$' | tail -1)"
is "สำเนาไม่มีข้อความที่อ่านได้" "$(grep -ac 'BRIDGE_TOKEN\|PostgreSQL\|suite.env' "$C")" 0
DAY="$(basename "$C" .cms)"; mv "backups/$DAY" /tmp/original
unpack() { printf '%s\n' "$2" | setsid -w script -qec "./offsite.sh --unpack '$1' '$KEY'" /dev/null; }
not_ "รหัสผ่านกุญแจผิด = เปิดไม่ได้" unpack "$C" wrong-pass
cp "$C" "/tmp/$DAY.cms"; printf 'X' | dd of="/tmp/$DAY.cms" bs=1 seek=5000 conv=notrunc 2>/dev/null
not_ "สำเนาถูกแก้ = เปิดไม่ได้" unpack "/tmp/$DAY.cms" test-pass
is "ไม่ทิ้งชุดเสียไว้" "$(ls -d "backups/$DAY" 2>/dev/null | wc -l)" 0
yes_ "ถอดรหัสสำเนา" unpack "$C" test-pass
yes_ "เนื้อหาตรงต้นฉบับทุกไฟล์" diff -r /tmp/original "backups/$DAY"
sql "delete from app.nfc_card where uid='BAC00001'" >/dev/null
CA="$(sha256sum </tmp/root.crt)"
dc stop https >/dev/null 2>&1; dc rm -f https >/dev/null 2>&1; docker volume rm ${P}_https-data >/dev/null
put LINK_X_TEST 1; NYFLOW_RESTORE_CONFIRM=RESTORE ./restore.sh --apply "backups/$DAY" >/tmp/out 2>&1; rc=$?
is "กู้คืนจริงจากสำเนานอกเครื่อง" $rc 0
is "ข้อมูลที่หายกลับมา" "$(sql "select label from app.nfc_card where uid='BAC00001'")" "ก่อนสำรอง"
dc cp https:/data/caddy/pki/authorities/local/root.crt /tmp/root2.crt >/dev/null 2>&1
is "CA ของ HTTPS เป็นตัวเดิม ไม่ต้องติดตั้งใหม่ทุกเครื่อง" "$(sha256sum </tmp/root2.crt)" "$CA"
./status.sh >/tmp/out 2>&1; cp /tmp/out /tmp/status
is "status เห็น HTTPS และสำเนานอกเครื่อง" "$(grep -c '✓ Link: ใบรับรอง\|✓ Dashboard: ใบรับรอง\|✓ สำเนานอกเครื่อง' /tmp/status)" 3
is "status เตือนว่ายังไม่มีหัวหน้าเวร" "$(grep -c '✗.*หัวหน้าเวร' /tmp/status)" 1
yes_ "เพิ่มหัวหน้าเวร" dc exec -T link-app python staff.py add 1001 "ทดสอบ หัวหน้าเวร" --supervisor
: >/tmp/out

echo "== update.sh"
yes_ "อัปเดตชุดที่กำลังใช้งาน" ./update.sh --skip-pull
sed -i 's/^LINK_STAFF_LOGIN=.*/LINK_STAFF_LOGIN=/' .env
u=$(sets pre-update); id="$(dc ps -q link-app)"
not_ "ค่าไม่ปลอดภัย = update หยุดก่อนแตะระบบ" ./update.sh --skip-pull
is "บริการเดิมยังทำงาน และยังไม่ได้เริ่มสำรอง" "$(dc ps -q link-app) $(sets pre-update)" "$id $u"
echo; echo "ผ่าน $((n - bad))/$n"; cat /tmp/status
[[ $bad == 0 ]]
