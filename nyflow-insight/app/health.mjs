// ความสดและความครบของข้อมูล แยกเป็นคนละเรื่อง: เวลาที่ดึง, รายการล่าสุดในฐาน, ฐานสำรองตามหลังเท่าไร, ดึงครบทุกส่วนไหม
const DAY = 24 * 36e5;
export const thai = (ms = Date.now()) => new Date(ms + 7 * 36e5).toISOString().slice(0, 16).replace("T", " ");
export const minsSince = (t, now = Date.now()) => Math.floor((now - Date.parse(t.replace(" ", "T") + ":00+07:00")) / 6e4);

/** วินาทีที่ฐานสำรองตามหลังฐานหลัก: null = ไม่รู้ (ไม่มีสิทธิ์ดู หรือไม่ใช่ฐานสำรอง), -1 = การคัดลอกหยุดอยู่ */
export async function replicaLag(q) {
  let rows;
  try { rows = await q("SHOW SLAVE STATUS"); } catch (e) { if (e.fatal) throw e; return null; }
  if (!Array.isArray(rows) || !rows.length) return null;
  const secs = rows.map(r => { const s = r.Seconds_Behind_Master; return s === null || s === undefined || s === "" ? -1 : Number(s); });
  if (secs.some(s => s < 0)) return -1;
  return secs.every(Number.isFinite) ? Math.min(Math.round(Math.max(...secs)), DAY) : null;
}

/** รู้ว่าฐานสำรองตามทัน = ช่วงเงียบไม่ใช่ปัญหา; ไม่รู้ = ใช้อายุรายการล่าสุดเตือนไว้ก่อน แต่ไม่บอกว่าเป็นความหน่วงของฐาน */
export function statusOf({ state, error, now = Date.now(), every, staleDay, staleNight, lagMax }) {
  const at = thai(now), h = Number(at.slice(11, 13)), age = state.latest && minsSince(state.latest, now), lag = state.lag ?? null;
  const late = lag !== null ? lag < 0 || lag > lagMax * 60 : age === null || age > (h >= 8 && h < 16 ? staleDay : staleNight);
  return { now: at, error, fetchedAt: state.fetchedAt, latest: state.latest, latestAge: age, lag,
    stopped: Boolean(state.fetchedAt) && minsSince(state.fetchedAt, now) > every * 2 + 5,
    stale: Boolean(state.fetchedAt) && late };
}

/** ครบ = ดึงได้ทุกส่วน และตรวจยอดกระทบกันได้ครบแล้วตรง */
export const complete = r => Boolean(r) && r.balanced === true && !r.missing?.length;
export const healthWord = (s, today) => s.error || (!s.fetchedAt ? "starting" : s.stopped ? "stopped" : s.stale ? "stale" : complete(today) ? "ok" : "partial");

/** ป้ายสถานะ HiWin บนทุกหน้า: เขียวเมื่อดึงสำเร็จ สด และครบเท่านั้น /health เปิดได้โดยไม่ใส่รหัส จึงไม่บอกสาเหตุหรือชื่อเครื่อง
 *  tried = ดึงจบอย่างน้อยหนึ่งรอบตั้งแต่เปิดโปรแกรม (เพิ่งเปิดเครื่องแล้วเจอผลเก่าในไฟล์ ยังไม่ใช่ต่อไม่ได้) */
export function hiwinBadge(s, today, { demo, tried }) {
  const state = s.error || (tried && s.stopped) ? "down" : !s.fetchedAt || s.stopped ? "waiting" : s.stale ? "late" : complete(today) ? "ok" : "partial";
  return { state, at: (state === "late" ? s.latest : s.fetchedAt) ?? null, now: s.now, demo };
}
