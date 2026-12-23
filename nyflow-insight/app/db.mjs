import mysql from "mysql2/promise";

const SAFE = new Set(["USAGE", "SELECT", "SHOW VIEW",
  "REPLICATION CLIENT", "BINLOG MONITOR", "SLAVE MONITOR", "REPLICA MONITOR"]); // ดูได้แค่สถานะการคัดลอกฐาน แก้ข้อมูลไม่ได้
/** คืนชื่อสิทธิ์ที่เกินอ่านอย่างเดียว ([] = ผ่าน) ไม่คืนข้อความ GRANT เพราะบางรุ่นมีแฮชรหัสผ่านปนอยู่ */
export function unsafeGrants(lines) {
  const bad = new Set();
  for (const s of lines) {
    if (/^REVOKE /i.test(s)) continue;
    const m = /^GRANT (.+?) ON /i.exec(s.replace(/\([^)]*\)/g, ""));
    if (!m) { bad.add("ROLE"); continue; }
    m[1].split(",").map(x => x.trim().toUpperCase()).filter(x => !SAFE.has(x)).forEach(x => bad.add(/^[A-Z_ ]+$/.test(x) ? x : "ROLE"));
    if (/WITH GRANT OPTION/i.test(s)) bad.add("GRANT OPTION");
  }
  return [...bad];
}

/** เปิด 1 การเชื่อมต่อ ตรวจสิทธิ์ บังคับอ่านอย่างเดียว ทำงาน แล้วปิดทันที */
export async function withReadOnly(cfg, work) {
  const conn = await mysql.createConnection({ ...cfg, connectTimeout: 8000, dateStrings: true, charset: "UTF8MB4_GENERAL_CI" });
  conn.on("error", () => {}); // การเชื่อมต่อที่หลุดจะโผล่ใน query ถัดไปอยู่แล้ว
  try {
    const q = async (sql, values) => (await conn.query({ sql, values, timeout: 20000 }))[0];
    const bad = unsafeGrants((await q("SHOW GRANTS FOR CURRENT_USER")).map(r => String(Object.values(r)[0])));
    if (bad.length) throw Object.assign(new Error("account can write"), { code: "WRITABLE", privileges: bad });
    const [{ v, ro }] = await q("SELECT VERSION() v, @@global.read_only ro");
    // ให้เซิร์ฟเวอร์ตัดคำสั่งที่นานเกิน 15 วินาทีเอง ไม่ทิ้งงานค้างในฐาน
    await q(/maria/i.test(v) ? "SET SESSION max_statement_time=15" : "SET SESSION max_execution_time=15000");
    await q("SET SESSION TRANSACTION READ ONLY");
    await q("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY");
    return await work(q, { readOnlyServer: Boolean(Number(ro)) });
  } finally {
    conn.destroy();
  }
}
