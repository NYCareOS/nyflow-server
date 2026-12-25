// ที่มาของผู้ป่วย ER ที่บันทึกใน NYFlow Link: ผู้ป่วยที่ OPD ส่งเข้า ER ยังเป็น OPD ใน HiWin ยอด ER ของ HiWin จึงไม่มีเคสเหล่านี้
// เป็นคนละวิธีนับกับยอดของ HiWin ห้ามบวกกัน อยู่ในหน่วยความจำอย่างเดียว และอ่านไม่ได้ก็ไม่กระทบส่วนอื่น
import { round5 } from "./publish.mjs";

export const ORIGIN_URL = "http://link-app:8791/er-origin";
export const goodOriginKey = k => /^[A-Za-z0-9_-]{32,128}$/.test(k || "");

// ซ่อน 1-4 ก่อนเสมอ แล้วจึงปัด: round5 รับยอดที่ซ่อนแล้วเท่านั้น ส่งเลข 1-4 เข้าไปตรง ๆ จะได้ 5 ต่างจาก 0 จนแยกออกได้
const shown = (n, mode) => { const safe = n > 0 && n < 5 ? -1 : n; return mode === "exact" ? safe : round5(safe); };

/** คำตอบของ Link -> เลขที่แสดงได้ หรือ null เมื่อรูปแบบผิดหรือเป็นของวันอื่น */
export function originOf(body, day, mode) {
  const n = body?.by_origin, ok = x => Number.isSafeInteger(x) && x >= 0 && x < 1e5;
  if (body?.date !== day || !ok(n?.opd) || !ok(n?.unspecified)) return null;
  return { opd: shown(n.opd, mode), unspecified: shown(n.unspecified, mode) };
}

/** เลขดิบจาก Link สำหรับโหมดเลขเต็มในหน่วยความจำเท่านั้น */
export function originRawOf(body, day) {
  const n = body?.by_origin, ok = x => Number.isSafeInteger(x) && x >= 0 && x < 1e5;
  if (body?.date !== day || !ok(n?.opd) || !ok(n?.unspecified)) return null;
  return { opd: n.opd, unspecified: n.unspecified };
}

/** on = ตั้งรหัสไว้, ok = เลขล่าสุดเป็นของวันนี้และยังไม่เก่า */
export function createOrigin({ key, mode, now, log, every, url = ORIGIN_URL, get = fetch }) {
  let last = null, failing = false;
  const fresh = () => Boolean(last) && last.at.slice(0, 10) === now().slice(0, 10) && Date.now() - last.ms <= 3 * every * 6e4;
  return {
    async refresh() {
      if (!key) return;
      const at = now();
      try {
        const r = await get(url, { headers: { Authorization: "Bearer " + key }, redirect: "error", signal: AbortSignal.timeout(3000) });
        const body = r.ok ? await r.json() : null;
        const got = body ? originOf(body, at.slice(0, 10), mode) : null;
        const raw = body ? originRawOf(body, at.slice(0, 10)) : null;
        if (!got || !raw) throw Object.assign(new Error("bad answer"), { code: r.ok ? "BAD_ANSWER" : "HTTP_" + r.status });
        last = { at, ms: Date.now(), ...got, raw };
        if (failing) log("origin_recovered");
        failing = false;
      } catch (e) {
        if (!failing) log("origin_failed", { code: e.code || e.cause?.code || e.name || "UNKNOWN" });
        failing = true;
      }
    },
    view() {
      if (!key) return { on: false };
      const ok = fresh();
      return ok ? { on: true, ok, at: last.at, opd: last.opd, unspecified: last.unspecified } : { on: true, ok };
    },
    viewFull() {
      if (!key) return { on: false };
      const ok = fresh();
      return ok ? { on: true, ok, at: last.at, opd: last.raw.opd, unspecified: last.raw.unspecified } : { on: true, ok };
    },
  };
}
