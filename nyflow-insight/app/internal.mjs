// เลขเตียงตรงสำหรับ Notify เท่านั้น ใช้เทียบเกณฑ์ภายใน ไม่ใช่ให้คนอ่าน
// อยู่ในหน่วยความจำอย่างเดียว: ไม่ลงไฟล์ ไม่ลง log ไม่ออกหน้าเว็บ และอยู่คนละพอร์ตกับหน้าเว็บ
import http from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";

export const INTERNAL_PORT = 8091;
export const goodInternalKey = k => /^[A-Za-z0-9_-]{32,128}$/.test(k || "");

/** ยอดเตียงก่อนปัด หรือ null เมื่ออ่านไม่ได้หรือถูกซ่อนเพราะเป็นกลุ่มเล็ก (ค่าติดลบ) */
export function bedsOf(raw, fetchedAt) {
  const ward = raw?.ward;
  if (!ward || !fetchedAt || !Number.isInteger(ward.used) || ward.used < 0) return null;
  const open = ward.rows.reduce((n, row) => n + (row[2] > 0 ? row[2] : 0), 0);
  return open > 0 ? { fetchedAt, used: ward.used, open } : null;
}

const digest = s => createHash("sha256").update(s).digest();

/** ตอบเฉพาะ GET /beds ที่ถือรหัสภายในถูก รหัสดูหน้าเว็บใช้ที่นี่ไม่ได้ */
export function createInternalServer(key, read) {
  if (!goodInternalKey(key)) throw new Error("BAD_INTERNAL_KEY");
  const want = digest("Bearer " + key);
  return http.createServer((req, res) => {
    const send = (code, body) => { res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }); res.end(JSON.stringify(body)); };
    if (!timingSafeEqual(digest(req.headers.authorization || ""), want)) return send(401, { error: "unauthorized" });
    if (req.method !== "GET" || req.url !== "/beds") return send(404, { error: "not_found" });
    const beds = read();
    send(beds ? 200 : 503, beds ?? { error: "not_ready" });
  });
}
