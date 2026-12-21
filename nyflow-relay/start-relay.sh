#!/bin/sh
# เปิดเครื่องช่วยส่ง NYFlow บน Linux/macOS (ต้องมี Node 20 ขึ้นไป)
cd "$(dirname "$0")" && exec node relay.mjs
