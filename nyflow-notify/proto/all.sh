#!/bin/sh
# รันทุกแบบ 18 วัน: sh proto/all.sh [ชื่อแบบ...]
cd "$(dirname "$0")/.." || exit 1
# ของเดิมที่ใช้เทียบ = โค้ดรุ่น v1.2.0-rc.4 จริง
[ -d proto/.rc4 ] || { mkdir proto/.rc4 && git -C .. archive 811401c nyflow-notify/src nyflow-relay/relay.mjs | tar x -C proto/.rc4; } || exit 1
[ $# -gt 0 ] || set -- $(python3 -c "import json;print(*json.load(open('proto/variants.json')))")
for v in "$@"; do JOBS=${JOBS:-6} python3 proto/run.py "$v" "$(python3 -c "import json,sys;print(json.dumps(json.load(open('proto/variants.json'))[sys.argv[1]]))" "$v")" || exit 1; done
