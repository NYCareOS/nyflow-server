@echo off
cd /d "%~dp0"
if not exist config.env (
  echo [!] ยังไม่มีไฟล์ config.env กรุณาคัดลอก config.env.example เป็น config.env และใส่ IP ของเซิร์ฟเวอร์ก่อนครับ
  pause
  exit /b 1
)
echo Starting NYCare ACR122U Bridge...
python acr122u_bridge.py
pause
