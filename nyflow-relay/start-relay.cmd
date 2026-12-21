@echo off
REM เปิดเครื่องช่วยส่ง NYFlow บน Windows (ต้องมี Node 20 ขึ้นไป)
cd /d "%~dp0"
node relay.mjs >> relay.log 2>&1
