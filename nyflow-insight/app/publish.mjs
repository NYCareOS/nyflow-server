// กันการลบเลขระหว่างหน้า: "วันนี้" กับ "สัปดาห์ล่าสุดที่จบแล้ว" แสดงพร้อมกันและเปลี่ยนไปเรื่อย ๆ
// ถ้าเลขทั้งสองชุดละเอียดทั้งคู่ คนที่จดไว้หลายวันลบกันแล้วรู้กลุ่ม 1-4 ครั้งที่ซ่อนไว้ได้ จึงใช้สองข้อนี้คู่กัน
//   1) สัปดาห์ จ.-อา. ที่จบแล้ว เผยแพร่ชุดเดียว ไม่คิดใหม่
//   2) ยอดของวันนี้และยอดรายวันของสัปดาห์นั้นปัดทีละ 5 และไม่แยก 0 กับ 1-4 (รวมเป็น -3 แสดงว่า "0–4")
//      เพราะแค่รู้ว่า "มีอย่างน้อย 1 ครั้ง" ก็ใช้ไล่เลขต่อได้ ยอดรวมทั้งสัปดาห์ยังตรงทุกตัว
import { addDays } from "./report.mjs";
import { complete } from "./health.mjs";

export const MODES = ["round5", "exact"];
export const PUBLISH_HOUR = 6; // จันทร์ก่อน 6 โมง คนไข้คืนวันอาทิตย์อาจยังรับยาไม่เสร็จ

/** จันทร์ถึงอาทิตย์ล่าสุดที่จบแล้ว ก่อนวันที่ day */
export function lastWeek(day) {
  const until = addDays(day, -((new Date(day + "T00:00:00Z").getUTCDay() + 6) % 7) - 1);
  return { from: addDays(until, -6), until };
}

/** ถึงเวลาดึงสัปดาห์ใหม่หรือยัง: latest = เวลารายการล่าสุดในฐาน, lag = วินาทีที่ฐานสำรองตามหลัง (null = ไม่รู้) */
export function weekDue({ week, now, latest, lag, lagMax }) {
  const { from, until } = lastWeek(now.slice(0, 10));
  if (week?.from === from) return null; // เผยแพร่แล้ว ห้ามคิดใหม่แม้ฐานเปลี่ยน
  if (now.slice(0, 10) === addDays(until, 1) && Number(now.slice(11, 13)) < PUBLISH_HOUR) return null;
  if (latest.slice(0, 10) <= until || (lag !== null && (lag < 0 || lag > lagMax * 60))) return null; // ฐานสำรองยังมาไม่ถึงสิ้นสัปดาห์
  return { from, until };
}
/** สัปดาห์ที่ดึงได้ไม่ครบ: วันจันทร์รอดึงใหม่ถ้ายังมีสัปดาห์ก่อนให้ดู พ้นวันจันทร์แสดงเท่าที่มี */
export const weekReady = ({ old, week, journey, day }) => (complete(week) && Boolean(journey)) || !old || day !== addDays(week.until, 1);

export const FEW = -3; // 0 ถึง 4 ครั้ง: ไม่มีเลยหรือมีน้อย ไม่บอกว่าอย่างไหน
const by5 = n => (n > 0 ? Math.max(5, 5 * Math.round(n / 5)) : n === -2 ? n : FEW); // -2 (ซ่อน อาจเป็นกี่ครั้งก็ได้) คงเดิม
// ตัวเลขที่ไม่ใช่จำนวนครั้ง ที่เหลือปัดหมด ช่องใหม่ที่ลืมใส่ตรงนี้จึงถูกปัดไว้ก่อน ไม่หลุดเป็นเลขละเอียด
const KEEP = new Set(["days", "med", "p25", "p75", "p80", "iqr", "h", "peakHour", "labDeltaHx", "labDeltaReg", "postLabMed", "postLabP80"]);
export function share5(x) {
  // ไม่มีข้อมูล, 0% และ 100% บอกว่ามีฝั่งที่เป็น 0 ต้นทางไม่ส่งมาอยู่แล้ว ถ้าหลุดมาให้ซ่อนไว้ก่อน
  if (x.pct === null || (!x.bound && x.pct % 100 === 0)) return { ...x, pct: null, bound: 0, hid: true };
  if (x.bound === 2) return x;
  if (x.bound) return { ...x, pct: 5 * (x.bound > 0 ? Math.floor(x.pct / 5) : Math.ceil(x.pct / 5)) };
  return { ...x, pct: Math.min(95, Math.max(5, 5 * Math.round(x.pct / 5))), bound: 2 };
}
export function round5(x, key = "") {
  if (typeof x === "number") return KEEP.has(key) ? x : by5(x);
  if (Array.isArray(x)) return x.map(v => round5(v, key));
  if (!x || typeof x !== "object") return x;
  const o = Object.fromEntries(Object.entries(x).map(([k, v]) => [k, k === "pct" || k === "bound" ? v : round5(v, k)]));
  return "pct" in x && "bound" in x ? share5(o) : o;
}

/** ยอดของวันนี้ตามค่าตั้ง: rounded บอกหน้าเว็บให้เขียน "ราว" จำนวนเตียงที่มีเป็นค่าตั้ง ไม่ใช่ยอดคนไข้ */
export function todayOut(report, mode) {
  if (!report || mode === "exact") return report && { ...report, rounded: false };
  const out = round5(report);
  if (report.ward) out.ward.rows.forEach((row, i) => { row[2] = report.ward.rows[i][2]; });
  return { ...out, rounded: true };
}

/** สัปดาห์ที่จบแล้วตามค่าตั้ง: ปัดเฉพาะยอดรายวันตอนส่งให้หน้าเว็บ ที่เก็บไว้เป็นเลขเดิม เปลี่ยนค่าตั้งจึงไม่ต้องดึงใหม่ */
export function weekOut(week, mode) {
  if (!week || mode === "exact") return week && { ...week, dayRounded: false };
  return { ...week, clin: week.clin.map(c => ({ ...c, day: round5(c.day) })), appt: round5(week.appt), dayRounded: true };
}

// ยอดของสัปดาห์ที่ยังไม่จบ รวมจากยอดรายวันที่ปัดแล้วบนหน้าเดียวกันเท่านั้น จึงไม่บอกอะไรเพิ่ม
// วันที่เป็น 0–4 นับกลาง ๆ วันละ 2 ถ้าวันแบบนี้มีผลเกิน 1 ใน 10 ของยอด หรือมีวันที่ซ่อน ให้ซ่อนทั้งยอด
function addDaysShown(days) {
  const known = days.reduce((n, v) => n + Math.max(v, 0), 0), few = days.filter(v => v === FEW).length;
  return days.includes(-2) || !known || 40 * few > known ? -2 : by5(known + 2 * few);
}
/** ซ่อนจำนวนครั้งทุกช่อง เหลือเวลารอ (KEEP) และร้อยละที่ปัดทีละ 5 */
export function hideCounts(x, key = "") {
  if (typeof x === "number") return KEEP.has(key) ? x : -2;
  if (Array.isArray(x)) return x.map(v => hideCounts(v, key));
  if (!x || typeof x !== "object") return key === "few" ? false : x;
  const o = Object.fromEntries(Object.entries(x).map(([k, v]) => [k, k === "pct" || k === "bound" ? v : hideCounts(v, k)]));
  return "pct" in x && "bound" in x ? share5(o) : o;
}
/** สัปดาห์ที่ยังไม่จบและต้องปกปิด: เปิดดูทุกวันแล้วเอายอดสะสมมาลบกันได้ แม้ปัดทีละ 5 หรือ 10 จึงแสดงจำนวนเฉพาะรายวัน */
export const openWeek = ({ kind, partial }) => kind === "week" && Boolean(partial);
export function openWeekOut(report, mode) {
  if (!report || mode === "exact") return todayOut(report, mode);
  const out = { ...hideCounts(report), rounded: true, dayRounded: true, countsHidden: true };
  if (!report.clin) return out;
  out.clin = report.clin.map(c => { const day = round5(c.day); return { ...c, day, n: addDaysShown(day), hr: hideCounts(c.hr) }; });
  out.appt = round5(report.appt);
  if (out.appt) out.total.appt = addDaysShown(out.appt.map(x => x[1]));
  if (report.ward) out.ward.rows.forEach((row, i) => { row[2] = report.ward.rows[i][2]; });
  return out;
}

/** สัปดาห์ที่เลือกเองและจบแล้ว: ปัดทั้งหน้าเหมือนรายวัน และซ่อนรับใหม่/จำหน่ายของหอ
 *  เพราะผู้ป่วยต้นช่วง + รับใหม่ - จำหน่าย = ปลายช่วง เอาไปลบกับเดือนแล้วเหลือเศษ 1-2 วันได้ */
export function pickedWeekOut(report, mode) {
  const out = todayOut(report, mode);
  if (mode !== "exact" && out?.ward) out.ward.rows = out.ward.rows.map(([label, n, beds]) => [label, n, beds, -2, -2]);
  return out;
}

/** ช่วงที่เลือกเองต้องปัดทั้งหน้าไหม: รายวัน, รายสัปดาห์ (สัปดาห์ที่เลขตรงลบกับเดือนแล้วเหลือเศษแค่ 1-2 วัน), เดือนที่ยังไม่จบ (เปิดสองเวลาแล้วลบกันได้) และเดือนที่ลงตัวเป็นสัปดาห์ จ.-อา. พอดี (ลบกับสัปดาห์ที่เก็บไว้ได้) */
export const roughPeriod = ({ kind, partial, from, until }) => kind === "day" || kind === "week" || Boolean(partial) || (lastWeek(from).until === addDays(from, -1) && lastWeek(addDays(until, 1)).until === until);

/** ผลที่เก็บไว้จากค่าตั้งเดิม: ทิ้งเฉพาะของวันนี้ สัปดาห์ที่เผยแพร่แล้วต้องคงชุดเดิม */
export const keepState = (old, mode) => (old.mode === mode ? old : { ...old, mode, fetchedAt: null, today: null, journeyToday: null });

/** สัปดาห์ของเครื่องสแกน: คัดครั้งเดียวเมื่อไม่มีสแกนของสัปดาห์นั้นรอจับคู่ (อย่างช้าคือครบเวลารอจับคู่) */
export function scanWeekDue({ scanWeek, week, waiting }) {
  if (!week || scanWeek?.until === week.until) return null;
  return waiting.some(day => day <= week.until) ? null : { from: week.from, until: week.until };
}
