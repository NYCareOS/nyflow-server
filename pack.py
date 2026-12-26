"""แพ็กชุดติดตั้งสำหรับ IT จากรายการไฟล์ที่กำหนดเท่านั้น: python3 pack.py <ปลายทาง.zip>"""
import pathlib, re, sys, unicodedata, zipfile
ROOT = pathlib.Path(__file__).resolve().parent / 'nyflow-insight'
FILES = '''.dockerignore .env.example Dockerfile docker-compose.yml docker-compose.scan.yml package.json package-lock.json คู่มือติดตั้ง-IT.md
app/boxes.mjs app/health.mjs app/overview.mjs app/public/boxes.html app/public/boxes.js app/public/overview.html app/public/overview.js
app/db.mjs app/match.mjs app/report.mjs app/scan.mjs app/server.mjs app/public/index.html app/public/app.css app/public/app.js
sql/create-user.sql sql/create-scan-user.sql
popup-windows/Popup.cs popup-windows/popup.ini.example popup-windows/install-popup.cmd popup-windows/install-popup.ps1 popup-windows/uninstall-popup.cmd popup-windows/uninstall-popup.ps1'''.split()
FILES += [f'popup-windows/voice/{s}.wav' for s in 'saved er_saved already_dispensed invalid_hn error key_rejected offline'.split()]
FILES += ['app/alert-strip.mjs', 'app/public/alert-strip.js']
out = pathlib.Path(sys.argv[1]); tmp = out.with_suffix('.zip.tmp'); allowed_ip = re.compile(r'^(127\.|192\.0\.2\.|0\.0\.0\.0)')
with zipfile.ZipFile(tmp, 'w', zipfile.ZIP_DEFLATED) as z:
    for name in FILES:
        data = (ROOT / name).read_bytes()
        if not name.endswith('.wav'):
            text = data.decode('utf-8')
            # The scanner setup Wi-Fi has a fixed gateway. Match only its instruction.
            if name == 'app/public/boxes.js':
                text = text.replace('เปิด 192.168.4.1 ใส่รหัสนี้ในช่อง “รหัสกล่อง”', '', 1)
            ips = [i for i in re.findall(r'(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?![\d.])', text) if not allowed_ip.match(i)]
            mails = re.findall(r'[\w.+-]+@[\w-]+\.\w+', text) if name != 'package-lock.json' else []
            if ips or mails: tmp.unlink(); sys.exit(f'หยุด: พบ IP หรืออีเมลใน {name}')
            if name == '.env.example' and re.search(r"(?m)^\w*(PASSWORD|KEY|USER|HOST|_IP)=(?!''$|$)", text): tmp.unlink(); sys.exit('หยุด: .env.example มีค่าจริง')
        i = zipfile.ZipInfo('nyflow-insight/' + unicodedata.normalize('NFC', name), (2026, 12, 20, 12, 0, 0)); i.external_attr = 0o100644 << 16; i.compress_type = zipfile.ZIP_DEFLATED
        z.writestr(i, data)
tmp.replace(out); print(f'{out} {len(FILES)} files')
