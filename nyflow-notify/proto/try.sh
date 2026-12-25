#!/bin/sh
# ลองซ้ำจากศูนย์ ข้อมูลสมมติเท่านั้น: sh proto/try.sh [mutate]
# เปิดฐานทดสอบ รันของเดิมกับต้นแบบ 18 วัน ให้คะแนน แล้วลบฐานทดสอบ
cd "$(dirname "$0")/.." || exit 1
# สองคำสั่งใช้ฐานทดสอบคนละตัว จึงรันพร้อมกันได้
export NY_PG=nynotify-alarm-pg NY_PORT=55439
[ "$1" = mutate ] && export NY_PG=nynotify-alarm-pg2 NY_PORT=55440
docker run -d --name "$NY_PG" --tmpfs /var/lib/postgresql/data -e POSTGRES_PASSWORD=synthetic -p 127.0.0.1:$NY_PORT:5432 postgres:16-alpine >/dev/null || exit 1
trap 'docker rm -f $NY_PG >/dev/null' EXIT
n=0; until docker exec "$NY_PG" psql -h 127.0.0.1 -U postgres -c 'select 1' >/dev/null 2>&1; do n=$((n+1)); [ $n -lt 60 ] || exit 1; sleep 0.5; done
if [ "$1" = mutate ]; then python3 proto/mutate.py; exit; fi
sh proto/all.sh now proposed && python3 proto/score.py now && python3 proto/score.py proposed
