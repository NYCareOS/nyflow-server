// คอขวดตามเวลา: ในแต่ละช่วง 30 นาที มีคนรออยู่ที่ขั้นตอนไหนกี่คน (เฉลี่ย) และขั้นตอนไหนค้างมากสุด
// อ่านแถวดิบไว้ในแรมชั่วคราวเพื่อรวมยอด ไม่อ่าน HN และไม่ส่งแถวรายคนออกไป
import { CLN_EXPR, IN_RANGE, JOURNEY_CLINICS, LAB_STAMP, isPermOrFieldErr, parseDateTimeMin, parseHHMM } from "./journey.mjs";

export const STEPS = ["hx", "lab", "xr", "dr"];
export const SLOT = 30, START = 360, SLOTS = 20; // 06:00-16:00 น.
export const NECK_MIN = 10; // คนรอน้อยกว่านี้ยังไม่เรียกคอขวด
const IDS = ["10100", "c0100"], LABELS = new Map(JOURNEY_CLINICS);
const MAX_WAIT = 480; // เกิน 8 ชม. ถือว่าเวลาผิด เหมือนตัวชี้วัดอื่น
const MIN_VISITS = 10, QUIET = 0.25; // วันที่มีคนน้อยกว่านี้ถือเป็นวันหยุดหรือวันที่คลินิกไม่เปิด
const OPEN_AFTER = 3; // ถือว่าขั้นตอนเปิดแล้วเมื่อมีคนเสร็จคนที่ 3 ของวัน (คนเดียวอาจเป็นเวลาที่คีย์ผิด)
const MIN_DAYS = 3; // ยอดคนเข้าออกแสดงเมื่อเป็นค่ากลางของหลายวัน เอาไปลบกับยอดรายวันไม่ได้
export const BOTTLENECK_WORDS = new Set([...STEPS, ...IDS, ...IDS.map(id => LABELS.get(id)), "no_time_columns"]);

const SQL = `SELECT
  DATE_FORMAT(o.vstdttm,'%Y-%m-%d %H:%i') AS vstdttm,
  ${CLN_EXPR} AS cln,
  o.nrxtime,
  o.drxtime,
  (SELECT MIN(${LAB_STAMP("l.senddate", "l.sendtime")}) FROM lbbk l WHERE l.vn=o.vn) AS lab_send_dt,
  (SELECT MAX(${LAB_STAMP("l.approvedate", "l.approvetime")}) FROM lbbk l WHERE l.vn=o.vn) AS lab_approve_dt,
  (SELECT MIN(NULLIF(x.rqttime,0)) FROM xryrqt x WHERE x.vn=o.vn) AS xr_rqttime,
  (SELECT MAX(NULLIF(g.xrytime,0)) FROM xryrgt g WHERE g.vn=o.vn) AS xr_xrytime
FROM ovst o
WHERE ${IN_RANGE} AND ${CLN_EXPR} IN (${IDS.map(id => `'${id}'`).join(",")}) AND o.vn IS NOT NULL AND TRIM(o.vn) NOT IN ('','0')`;

/** นาทีของวันที่ลงทะเบียนจาก 'YYYY-MM-DD HHMM' (วันถัดไปได้ค่าเกิน 1440) */
function stampMin(value, base) {
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{4})$/.exec(String(value ?? "").trim());
  const day = m && parseDateTimeMin(m[1] + " 00:00"), hm = m && parseHHMM(m[2]);
  return m && day !== null && hm !== null ? day - base + hm : null;
}

/**
 * แบ่งเวลาของคนไข้ 1 ครั้งเป็นช่วงต่อกัน คนหนึ่งอยู่ขั้นตอนเดียวในแต่ละนาที
 * ลงทะเบียน → ซักประวัติ → (ผลแล็บ/เอกซเรย์) → แพทย์ตรวจเสร็จ ถ้ารอผลสองอย่างพร้อมกันนับที่อย่างที่เสร็จช้ากว่า
 * complete = เวลาซักประวัติและตรวจเสร็จใช้ได้ทั้งคู่
 */
export function segmentsOf(r) {
  const at = parseDateTimeMin(r.vstdttm);
  if (at === null) return null;
  const reg = at % 1440, base = at - reg, hx = parseHHMM(r.nrxtime), dr = parseHHMM(r.drxtime), out = [];
  const ok = (a, b) => a !== null && b !== null && b >= a && b - a <= MAX_WAIT;
  if (!ok(reg, hx)) return { reg, complete: false, segs: out };
  const add = (k, a, b) => {
    if (b <= a) return;
    const last = out.at(-1);
    if (last?.k === k && last.b === a) last.b = b; else out.push({ k, a, b });
  };
  add("hx", reg, hx);
  if (!ok(hx, dr)) return { reg, complete: false, segs: out };
  const tests = [["lab", stampMin(r.lab_send_dt, base), stampMin(r.lab_approve_dt, base)], ["xr", parseHHMM(r.xr_rqttime), parseHHMM(r.xr_xrytime)]]
    .filter(([, a, b]) => ok(a, b)).map(([k, a, b]) => ({ k, a: Math.max(a, hx), b: Math.min(b, dr), end: b })).filter(x => x.b > x.a);
  const cuts = [...new Set([hx, dr, ...tests.flatMap(x => [x.a, x.b])])].sort((a, b) => a - b);
  for (let i = 1; i < cuts.length; i++) {
    const a = cuts[i - 1], b = cuts[i], now = tests.filter(x => x.a <= a && x.b >= b).sort((x, y) => y.end - x.end)[0];
    add(now ? now.k : "dr", a, b);
  }
  return { reg, complete: true, segs: out };
}

const zeros = () => new Array(SLOTS).fill(0);
const perStep = f => Object.fromEntries(STEPS.map(k => [k, f(k)]));
const slotOf = m => { const i = Math.floor((m - START) / SLOT); return i >= 0 && i < SLOTS ? i : -1; };
const newDay = () => ({ visits: 0, complete: 0, arr: zeros(), wait: perStep(zeros), in: perStep(zeros), out: perStep(zeros), ends: perStep(() => []) });

/** สะสมแถวดิบเป็นยอดรายวันต่อคลินิก */
export function foldRows(rows, days = new Map()) {
  for (const r of rows) {
    const id = String(r.cln || "").trim().toLowerCase(), v = IDS.includes(id) ? segmentsOf(r) : null;
    if (!v) continue;
    const key = `${id} ${String(r.vstdttm).slice(0, 10)}`;
    if (!days.has(key)) days.set(key, newDay());
    const d = days.get(key), a = slotOf(v.reg);
    d.visits++;
    if (v.complete) d.complete++;
    if (a >= 0) d.arr[a]++;
    for (const s of v.segs) {
      for (let i = Math.max(0, Math.floor((s.a - START) / SLOT)); i < SLOTS && START + i * SLOT < s.b; i++) {
        d.wait[s.k][i] += Math.max(0, Math.min(s.b, START + (i + 1) * SLOT) - Math.max(s.a, START + i * SLOT)); // นาที-คน เก็บเป็นจำนวนเต็ม
      }
      const i = slotOf(s.a), o = slotOf(s.b);
      if (i >= 0) d.in[s.k][i]++;
      if (o >= 0) d.out[s.k][o]++;
      d.ends[s.k].push(s.b);
    }
  }
  return days;
}

/** p = 0.5 ค่ากลาง, 0.8 = 8 ใน 10 วันไม่เกินนี้, 1 = วันที่มากสุด */
export function pick(values, p) {
  const a = [...values].sort((x, y) => x - y);
  if (p === 0.5) return a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2;
  return a[Math.ceil(p * a.length) - 1];
}

/** ช่องเวลาที่ขั้นตอนนี้เริ่มมีคนเสร็จจริง ก่อนหน้านั้นถือว่ายังไม่เปิด */
function openSlot(ends) {
  if (!ends.length) return null;
  const s = [...ends].sort((a, b) => a - b);
  return Math.max(0, Math.floor((s[s.length < OPEN_AFTER ? 0 : OPEN_AFTER - 1] - START) / SLOT));
}

function viewOf(days, p, exact) {
  const n = days.length, over = get => zeros().map((_, i) => pick(days.map(d => get(d)[i]), p));
  const wait = perStep(k => over(d => d.wait[k]).map(v => v / SLOT)), all = over(d => zeros().map((_, i) => STEPS.reduce((t, k) => t + d.wait[k][i], 0))).map(v => v / SLOT);
  const open = perStep(k => { const s = days.map(d => openSlot(d.ends[k])).filter(x => x !== null); return s.length ? pick(s, 0.5) : 0; });
  const neck = zeros().map((_, i) => { const k = STEPS.reduce((a, b) => (wait[b][i] > wait[a][i] ? b : a)); return Math.round(wait[k][i]) < NECK_MIN ? null : k; });
  const sum = perStep(k => wait[k].reduce((a, b) => a + b, 0)), total = STEPS.reduce((t, k) => t + sum[k], 0);
  const share = perStep(k => (total ? Math.round(100 * sum[k] / total) : 0)), top = Math.max(...STEPS.map(k => share[k]));
  const inn = perStep(k => over(d => d.in[k])), out = perStep(k => over(d => d.out[k]));
  const r = x => x.map(v => (exact ? Math.round(v) : v < 5 ? -3 : 5 * Math.round(v / 5))); // -3 = น้อยกว่า 5 รวมศูนย์
  const flow = exact || n >= MIN_DAYS;
  return {
    all: r(all), wait: perStep(k => r(wait[k])), neck, pre: neck.map((k, i) => k !== null && i < open[k]),
    share: exact ? share : perStep(k => 5 * Math.round(share[k] / 5)), main: total ? STEPS.filter(k => share[k] === top) : [],
    trend: perStep(k => zeros().map((_, i) => { const d = inn[k][i] - out[k][i]; return d >= 5 ? 1 : d <= -5 ? -1 : 0; })),
    arr: flow ? r(over(d => d.arr)) : null, in: flow ? perStep(k => r(inn[k])) : null, out: flow ? perStep(k => r(out[k])) : null,
  };
}

const weekdays = (from, until) => {
  const out = [];
  for (let t = Date.parse(from + "T00:00:00Z"); t <= Date.parse(until + "T00:00:00Z"); t += 864e5) {
    const wd = (new Date(t).getUTCDay() + 6) % 7;
    if (wd < 5) out.push([new Date(t).toISOString().slice(0, 10), wd]);
  }
  return out;
};

/** รวมยอดรายวันเป็นตาราง จันทร์-ศุกร์ ช่วงที่มีวันนั้นวันเดียวได้เลขของวันจริง หลายวันได้ค่ากลางกับวันที่แน่น */
export function summarize(days, { from, until, kind }, exact) {
  const list = weekdays(from, until), high = kind === "month" ? 1 : kind === "quarter" ? 0.8 : null;
  const clinics = IDS.map(id => {
    const all = list.map(([date, wd]) => ({ date, wd, d: days.get(`${id} ${date}`) }));
    const seen = all.filter(x => x.d).map(x => x.d.visits), floor = Math.max(MIN_VISITS, seen.length ? QUIET * pick(seen, 0.5) : 0);
    const used = all.filter(x => x.d && x.d.visits >= floor), visits = used.reduce((t, x) => t + x.d.visits, 0);
    const cov = visits ? 100 * used.reduce((t, x) => t + x.d.complete, 0) / visits : null;
    return {
      id, label: LABELS.get(id), cov: cov === null ? null : exact ? Math.round(cov) : 5 * Math.round(cov / 5),
      days: [0, 1, 2, 3, 4].filter(wd => all.some(x => x.wd === wd)).map(wd => {
        const mine = used.filter(x => x.wd === wd), total = all.filter(x => x.wd === wd), ds = mine.map(x => x.d);
        return { wd, date: high === null ? total[0].date : null, days: mine.length, off: total.length - mine.length,
          mid: ds.length ? viewOf(ds, 0.5, exact) : null, high: ds.length && high !== null ? viewOf(ds, high, exact) : null };
      }),
    };
  });
  return { ok: true, from, until, slot: SLOT, start: START, clinics };
}

const monthsOf = (from, to) => {
  const cuts = [from];
  for (;;) {
    const [y, m] = cuts.at(-1).split("-").map(Number), next = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
    if (next >= to) return cuts.map((c, i) => [c, cuts[i + 1] || to]);
    cuts.push(next);
  }
};

/** ดึงทีละเดือนต่อกัน ฐานสำรองจึงไม่ต้องทำคำสั่งยาวครั้งเดียว */
export async function buildBottleneck(q, period, onSkip = () => {}) {
  const days = new Map();
  try {
    for (const [a, b] of monthsOf(period.from, period.to)) foldRows(await q(SQL, [a, b]), days);
  } catch (e) {
    if (e.fatal || !isPermOrFieldErr(e)) throw e;
    onSkip("bottleneck", e);
    const no = { ok: false, reason: "no_time_columns" };
    return { masked: no, full: no };
  }
  return { masked: summarize(days, period, false), full: summarize(days, period, true) };
}
