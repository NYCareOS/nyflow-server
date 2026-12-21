# NYFlow Server

- [NYFlow-Server 1.1](NYFlow-Server/) ให้บริการหน้า Insight รับสแกน และติดตั้งป้ายแจ้งเตือน Windows ตาม [คู่มือติดตั้งสำหรับ IT](NYFlow-Server/คู่มือติดตั้ง-IT.md)
- [NYFlow Notify Phase 2](nyflow-notify/) อ่านยอดรวมจาก Server และทดลองแจ้งเตือนด้วย Mock และ Dry Run

เริ่มจากไฟล์ .env.example ของแต่ละระบบ เก็บรหัสผ่านและข้อมูลจริงไว้นอก Git ใช้ข้อมูลจำลองสำหรับการทดสอบ

## ตรวจสอบ

```sh
node test/scan-unit.mjs
cd nyflow-notify
npm ci
npm run build
npm test
```

สำหรับ Notify รุ่นนี้ หลัง build ให้คัดลอก public ไปที่ dist/public แล้วรัน node dist/src/main.js จากโฟลเดอร์ nyflow-notify เพื่อให้บริการหน้า Console

ต้นทาง Server fd60cfa และ Notify e6c8c4d รวมเฉพาะไฟล์โครงการโดยไม่ยกประวัติจากคลังเดิม
