// หน้าเปรียบเทียบ: เวลาลงทะเบียนถึงห้องยาของสองช่วง
// เก็บไว้ในเครื่องเฉพาะ "กี่ครั้งใช้กี่นาที" ต่อหน่วยต่อสัปดาห์ (จันทร์-อาทิตย์) ไม่มี HN/VN ไม่มีวันหรือเวลาของแต่ละครั้ง
// ค่ากลางของหลายสัปดาห์คิดจากจำนวนที่นำมารวมกันจึงเป็นค่าจริง ไม่ใช่ค่าเฉลี่ยของค่ากลาง
import fs from "node:fs";
import { addDays } from "./report.mjs";
import { APPT, isPermOrFieldErr, rowToMetrics } from "./journey.mjs";

export const CMP_UNITS = ["10100", "c0100", "20100", "z0200", "other"];
const TYPES = ["all", "walkin", "appt"], LENS = [1, 4, 13], WASH = [0, 1, 2, 4];
const FORMAT = 1, KEEP = 106, BATCH = 4, REFRESH_DAYS = 14; // เก็บราว 2 ปี เพื่อเทียบกับช่วงเดียวกันของปีก่อนได้
const PASS_MAX = 120;
const SLOW = [1969, 3024]; // ฐานตัดคำสั่งที่นานเกิน 15 วินาที (MariaDB, MySQL) ไดรเวอร์ไม่ได้ตั้งชื่อรหัสของ MariaDB ให้ จึงดูจากเลข
const SMALL = 10;    // สัปดาห์ที่หน่วยใดมี 1-9 ครั้ง ไม่ใช้เลย: เลื่อนช่วงแล้วลบกันจึงไม่เจอกลุ่มเล็ก
const BASE = 13;     // จำนวนสัปดาห์ก่อนหน้าที่ใช้ดูความแกว่งและแนวโน้มเดิม
const RHO = 0.3;     // เผื่อว่าสัปดาห์ติดกันมักคล้ายกัน จึงให้ช่วงความไม่แน่นอนกว้างขึ้น
const MIN_DF = 4;    // ข้อมูลน้อยกว่านี้ยังบอกความแกว่งปกติไม่ได้
const MIN_DIFF = 5;  // ต่างไม่ถึง 5 นาทีถือว่าใกล้เคียงกัน
const FAR = 13;      // สองช่วงห่างกันเกินนี้ ลากแนวโน้มเดิมไปไม่ถึง จึงถือว่าเชื่อได้น้อย

export const COMPARE_WORDS = new Set([...CMP_UNITS, ...TYPES, "ba", "ab", "base", "a", "wash", "b", "",
  "ok", "nodata", "overlap", "notyet", "early", "partial", "missing", "dropped", "size", "quiet", "coverage", "mix", "short", "retro", "length", "trend", "ctl", "noctl", "far",
  "down", "up", "same", "unsure", "fair", "low", "none"]);

const DAY = 864e5, time = d => Date.parse(d + "T00:00:00Z");
export const mondayOf = d => addDays(d, -((new Date(time(d)).getUTCDay() + 6) % 7));
const weeksBetween = (a, b) => Math.round((time(b) - time(a)) / (7 * DAY));
const range = n => Array.from({ length: Math.max(0, n) }, (_, i) => i);
const round5 = n => 5 * Math.round(n / 5);

// ---- เก็บสรุปรายสัปดาห์ ----
const SQL_WEEK = appt => `SELECT${appt}
  DATE_FORMAT(o.vstdttm,'%Y-%m-%d %H:%i') AS vstdttm, LOWER(TRIM(o.cln)) AS cln,
  (SELECT DATE_FORMAT(MAX(f.prtdttm),'%Y-%m-%d %H:%i') FROM prsc p JOIN prscpoint f ON f.prscno=p.prscno WHERE p.vn=o.vn AND f.prtdttm>='1000-01-01') AS rx_prtdttm
FROM ovst o WHERE o.vstdttm>=? AND o.vstdttm<? AND o.vn IS NOT NULL AND TRIM(o.vn) NOT IN ('','0')`;

/** สรุปหนึ่งสัปดาห์จากแถวดิบ: ต่อหน่วยมี [walk-in, มาตามนัด] แต่ละฝั่งมีจำนวนครั้ง n และ m = {นาที: กี่ครั้ง} */
export function summarizeWeek(rows, monday) {
  const units = Object.fromEntries(CMP_UNITS.map(u => [u, [0, 1].map(() => ({ n: 0, m: {} }))])), days = range(5).map(() => 0);
  let appt = true;
  for (const r of rows) {
    const x = rowToMetrics(r);
    if (!x) continue;
    if (x.appt === null) appt = false;
    const side = units[x.clinic][x.appt ? 1 : 0], i = Math.round((time(x.day) - time(monday)) / DAY);
    side.n++;
    if (x.regToRx !== null) side.m[x.regToRx] = (side.m[x.regToRx] || 0) + 1;
    if (x.clinic === "10100" && i < 5) days[i]++;
  }
  // วันทำการที่ OPD แทบไม่มีคน น่าจะเป็นวันหยุด (ระบบไม่มีปฏิทินวันหยุด จึงดูจากจำนวนคน)
  const top = Math.max(...days);
  return { appt, quiet: top ? days.filter(n => n < 0.3 * top).length : 5, units };
}

export function createCompare({ file, log = () => {} }) {
  let data = { format: FORMAT, weeks: {} };
  try { const old = JSON.parse(fs.readFileSync(file, "utf8")); if (old.format === FORMAT) data = old; } catch { /* ครั้งแรกยังไม่มีไฟล์ */ }
  let noAppt = ""; // วันที่อ่านตารางนัดไม่ได้หรือช้าเกิน: ไม่ลองซ้ำทั้งวัน จะได้ไม่กวนฐาน
  return {
    weeks: () => data.weeks,
    /** เติมสัปดาห์ที่จบแล้ว รอบละไม่กี่สัปดาห์เพื่อไม่กวนฐาน และอ่านสองสัปดาห์ล่าสุดซ้ำวันละครั้ง เผื่อมีการแก้ย้อนหลัง */
    async refresh(q, today) {
      const last = addDays(mondayOf(today), -7), want = range(KEEP).map(i => addDays(last, -7 * i));
      const stale = w => !data.weeks[w] || (data.weeks[w].at < today && time(today) - time(w) <= (REFRESH_DAYS + 7) * DAY);
      const todo = want.filter(stale).slice(0, BATCH);
      if (!todo.length) return 0;
      const next = Object.fromEntries(Object.entries(data.weeks).filter(([w]) => want.includes(w)));
      let done = 0, failed = null;
      for (const w of todo) {
        const args = [w, addDays(w, 7)];
        try {
          let rows;
          if (noAppt !== today) {
            try { rows = await q(SQL_WEEK(APPT), args); }
            catch (e) { if (e.fatal || !(isPermOrFieldErr(e) || SLOW.includes(e.errno))) throw e; noAppt = today; log("compare_no_appt", { code: e.code || e.errno }); }
          }
          rows ??= await q(SQL_WEEK(""), args); // ยังเทียบรวมได้ แค่แยกมาตามนัดไม่ได้
          next[w] = { at: today, ...summarizeWeek(rows, w) };
          done++;
        } catch (e) { failed = e; break; }
      }
      if (done) { // เก็บสัปดาห์ที่อ่านได้แล้วไว้ก่อน แม้สัปดาห์ถัดไปจะพลาด
        const saved = { format: FORMAT, weeks: next };
        fs.writeFileSync(file + ".tmp", JSON.stringify(saved));
        fs.renameSync(file + ".tmp", file);
        data = saved;
        log("compare_filled", { weeks: done });
      }
      if (failed) throw failed;
      return done;
    },
  };
}

// ---- คำนวณ ----
const total = m => Object.values(m).reduce((a, b) => a + b, 0);
function merge(maps) {
  const out = {};
  for (const m of maps) for (const [k, n] of Object.entries(m)) out[k] = (out[k] || 0) + n;
  return out;
}
/** เปอร์เซ็นไทล์แบบเดียวกับหน้า Journey แต่คิดจากจำนวนครั้งต่อนาที */
export function quantile(m, q, whole = true) {
  const list = Object.entries(m).map(([k, n]) => [Number(k), n]).sort((a, b) => a[0] - b[0]), size = total(m);
  if (!size) return null;
  const at = i => { for (const [v, n] of list) { if (i < n) return v; i -= n; } return null; };
  const pos = (size - 1) * q, lo = Math.floor(pos), v = at(lo) + (at(Math.ceil(pos)) - at(lo)) * (pos - lo);
  return whole ? Math.round(v) : v;
}

const filled = w => Boolean(w) && CMP_UNITS.some(u => w.units[u][0].n + w.units[u][1].n > 0);
const tiny = n => n > 0 && n < SMALL;
/** สัปดาห์หนึ่งของหน่วยที่เลือก หรือ null เมื่อไม่มีข้อมูลหรือมีกลุ่มเล็ก ยอดทุกตัวปัดทีละ 5 ตั้งแต่ระดับสัปดาห์
 *  ช่วงที่ยาวกว่านั้นเป็นผลบวกของยอดที่ปัดแล้ว ลบกันกี่แบบก็ได้แค่ยอดที่ปัดแล้ว */
export function weekCell(week, unit, type) {
  if (!week) return null;
  if (CMP_UNITS.some(u => tiny(week.units[u][0].n + week.units[u][1].n))) return null;
  const sides = week.units[unit], times = sides.map(s => total(s.m));
  if (type !== "all" && (!week.appt || sides.some(s => tiny(s.n)) || times.some(tiny))) return null;
  const pick = type === "all" ? sides : [sides[TYPES.indexOf(type) - 1]], m = merge(pick.map(s => s.m)), timed = total(m);
  if (timed < SMALL) return null;
  const pass = Object.entries(m).reduce((a, [k, n]) => a + (Number(k) <= PASS_MAX ? n : 0), 0);
  const split = week.appt && !sides.some(s => tiny(s.n));
  return { m, med: quantile(m, 0.5, false), n: round5(pick.reduce((a, s) => a + s.n, 0)), timed: round5(timed), pass: round5(pass), over: round5(timed - pass), walk: split ? round5(sides[0].n) : null, quiet: week.quiet };
}

const pctOf = (a, b) => (b ? Math.round((100 * a) / b) : null);
function periodOf(cells) {
  const add = k => cells.reduce((a, c) => a + c[k], 0), m = merge(cells.map(c => c.m));
  return { med: quantile(m, 0.5), p80: quantile(m, 0.8), pass: pctOf(add("pass"), add("pass") + add("over")), n: add("timed"), visits: add("n"),
    cover: Math.min(100, pctOf(add("timed"), add("n")) ?? 0), walkin: cells.every(c => c.walk !== null) ? pctOf(add("walk"), add("n")) : null, quiet: add("quiet"), used: cells.length };
}

// ค่าวิกฤต t สองด้าน 95%
const T95 = [12.71, 4.3, 3.18, 2.78, 2.57, 2.45, 2.36, 2.31, 2.26, 2.23, 2.2, 2.18, 2.16, 2.14, 2.13, 2.12, 2.11, 2.1, 2.09, 2.09, 2.08, 2.07, 2.07, 2.06, 2.06, 2.06, 2.05, 2.05, 2.05, 2.04];
const t95 = df => T95[Math.min(df, 30) - 1];
const mean = a => a.reduce((x, y) => x + y, 0) / a.length;
const inflate = (1 + RHO) / (1 - RHO);

/** ความแกว่งปกติของค่ากลางรายสัปดาห์ รวมจากหลายช่วงโดยไม่เอาส่วนต่างระหว่างช่วงมาปน */
function wobble(groups) {
  let ss = 0, df = 0;
  for (const g of groups) if (g.length > 1) { const mu = mean(g); ss += g.reduce((a, x) => a + (x - mu) ** 2, 0); df += g.length - 1; }
  return { v: df ? ss / df : null, df };
}
/** ช่วงความเชื่อมั่น 95% ของส่วนต่าง หรือ null เมื่อข้อมูลไม่พอ */
function band(diff, w, ka, kb) {
  if (w.df < MIN_DF) return null;
  const half = t95(w.df) * Math.sqrt(w.v * inflate * (1 / ka + 1 / kb));
  return { lo: diff - half, hi: diff + half };
}
/** แนวโน้มก่อนเริ่ม: ความชันต่อสัปดาห์ และส่วนต่างที่เหลือเมื่อเทียบกับเส้นแนวโน้มที่ลากต่อไป */
function trendOf(before, after) {
  const n = before.length;
  if (n < 6 || !after.length) return null;
  const mx = mean(before.map(p => p.x)), my = mean(before.map(p => p.y)), sxx = before.reduce((a, p) => a + (p.x - mx) ** 2, 0);
  const slope = before.reduce((a, p) => a + (p.x - mx) * (p.y - my), 0) / sxx;
  const v = before.reduce((a, p) => a + (p.y - my - slope * (p.x - mx)) ** 2, 0) / (n - 2), t = t95(n - 2);
  const se = Math.sqrt((v * inflate) / sxx), x = mean(after.map(p => p.x)), gap = mean(after.map(p => p.y)) - (my + slope * (x - mx));
  const half = t * Math.sqrt(v * inflate * (1 / n + 1 / after.length + (x - mx) ** 2 / sxx));
  return { slope, sig: Math.abs(slope) > t * se, gap, lo: gap - half, hi: gap + half };
}
const beyond = b => b !== null && (b.lo > 0 || b.hi < 0);
const ints = b => (b === null ? null : { lo: Math.floor(b.lo), hi: Math.ceil(b.hi) });

export class CompareError extends Error {}
const bad = msg => { throw new CompareError(msg); };

/** ตรวจค่าจากที่อยู่เว็บ รับเฉพาะตัวเลือกที่มีบนหน้า */
export function parseCompare(params) {
  const g = k => params.get(k) || "", one = (k, list, d) => { const v = g(k) || d; return list.map(String).includes(String(v)) ? v : bad(`${k} ไม่ถูกต้อง`); };
  const date = k => { const d = g(k); return /^20\d\d-\d\d-\d\d$/.test(d) && !Number.isNaN(time(d)) && addDays(d, 0) === d ? d : bad("เลือกวันที่ให้ครบ"); };
  const len = k => Number(one(k, LENS, 4)), mode = one("mode", ["ba", "ab"], "ba");
  const base = { mode, unit: one("unit", CMP_UNITS, "10100"), type: one("type", TYPES, "all"), ctl: one("ctl", ["none", ...CMP_UNITS], "none") };
  if (base.ctl === "none" || base.ctl === base.unit) base.ctl = "";
  return mode === "ba" ? { ...base, date: date("date"), len: len("len"), wash: Number(one("wash", WASH, 2)) } : { ...base, a: date("a"), la: len("la"), b: date("b"), lb: len("lb") };
}

/** ช่วงจริงที่ใช้ เป็นสัปดาห์เต็มเสมอ: วันเริ่มกลางสัปดาห์ ทั้งสัปดาห์นั้นนับเป็นช่วงปรับตัว */
export function windowsOf(o) {
  const list = (from, n) => range(n).map(i => addDays(from, 7 * i));
  if (o.mode === "ab") return { a: list(mondayOf(o.a), o.la), b: list(mondayOf(o.b), o.lb), wash: [] };
  const cut = mondayOf(o.date), gap = (cut === o.date ? 0 : 1) + o.wash;
  return { a: list(addDays(cut, -7 * o.len), o.len), wash: list(cut, gap), b: list(addDays(cut, 7 * gap), o.len) };
}

function measure(weeks, win, unit, type) {
  const cell = w => ({ w, c: weekCell(weeks[w], unit, type) });
  const first = win.a[0] < win.b[0] ? win.a[0] : win.b[0], base = range(BASE).map(i => addDays(first, -7 * (BASE - i))).map(cell);
  const at = { base, a: win.a.map(cell), wash: win.wash.map(cell), b: win.b.map(cell) }, on = l => l.filter(x => x.c), meds = l => on(l).map(x => x.c.med);
  if (!on(at.a).length || !on(at.b).length) return { at, ok: false };
  const A = periodOf(on(at.a).map(x => x.c)), B = periodOf(on(at.b).map(x => x.c)), diff = B.med - A.med;
  // ช่วงก่อนหน้าต่อกับช่วงแรกพอดี จึงรวมเป็นช่วงเดียว
  const head = win.a[0] < win.b[0] ? [...base, ...at.a] : [...base, ...at.b], tail = win.a[0] < win.b[0] ? at.b : at.a;
  return { at, ok: true, A, B, diff, w: wobble([meds(head), meds(tail)]), ka: A.used, kb: B.used };
}

/** ผลเปรียบเทียบที่ส่งให้หน้าเว็บ: จำนวนเต็มและรหัสคำเท่านั้น */
export function compare(weeks, o, today) {
  const have = Object.keys(weeks).filter(w => filled(weeks[w])).sort(), last = addDays(mondayOf(today), -7), win = windowsOf(o);
  const span = l => ({ from: l[0], until: addDays(l.at(-1), 6), weeks: l.length, done: l.filter(w => w <= last).length });
  const out = { mode: o.mode, unit: o.unit, type: o.type, ctl: o.ctl, have: { from: have[0] ?? null, until: have.length ? addDays(have.at(-1), 6) : null, weeks: have.length },
    spanA: span(win.a), spanB: span(win.b), wash: win.wash.length, change: o.mode === "ba" ? o.date : null, state: "ok", a: null, b: null, diff: null, trend: null, control: null, verdict: "unsure", trust: "none", why: [], warn: [], weeks: [] };
  if (win.a.some(w => win.b.includes(w))) return { ...out, state: "overlap" };
  if (!out.spanA.done || !out.spanB.done) return { ...out, state: "notyet" };
  const r = measure(weeks, win, o.unit, o.type);
  out.weeks = ["base", "a", "wash", "b"].flatMap(part => r.at[part].map(({ w, c }) => ({ w, part, med: c ? Math.round(c.med) : null, quiet: filled(weeks[w]) ? weeks[w].quiet : null }))).sort((x, y) => (x.w < y.w ? -1 : 1));
  if (!r.ok) return { ...out, state: "nodata" };
  const { A, B, diff } = r, ci = band(diff, r.w, r.ka, r.kb);
  Object.assign(out, { a: A, b: B, diff: { med: diff, ...(ints(ci) ?? { lo: null, hi: null }), p80: B.p80 - A.p80, pass: B.pass - A.pass } });

  const warn = (code, on) => on && out.warn.push(code), per = p => p.visits / p.used;
  warn("partial", out.spanA.done < win.a.length || out.spanB.done < win.b.length);
  warn("missing", [...win.a, ...win.b].some(w => w <= last && !filled(weeks[w])));
  warn("dropped", [...r.at.a, ...r.at.b].some(x => !x.c && filled(weeks[x.w])));
  warn("length", win.a.length !== win.b.length);
  warn("size", Math.max(per(A), per(B)) > 1.25 * Math.min(per(A), per(B)));
  warn("quiet", Math.abs(A.quiet / A.used - B.quiet / B.used) >= 0.5);
  warn("coverage", Math.abs(A.cover - B.cover) >= 10);
  warn("mix", o.type === "all" && A.walkin !== null && B.walkin !== null && Math.abs(A.walkin - B.walkin) >= 10);

  // แนวโน้มเดิมดูตามเวลาจริงเสมอ แม้ผู้ใช้เลือกช่วงใหม่เป็น A
  const [old, late] = win.a[0] < win.b[0] ? ["a", "b"] : ["b", "a"], far = weeksBetween(win[old].at(-1), win[late][0]) - 1 > FAR;
  if (!far) {
    const x = w => weeksBetween(win[old][0], w), pts = l => l.filter(p => p.c).map(p => ({ x: x(p.w), y: p.c.med }));
    const t = trendOf(pts([...r.at.base, ...r.at[old]]), pts(r.at[late]));
    if (t) out.trend = { ten: Math.round(10 * t.slope), sig: t.sig, gap: Math.round(t.gap), ...ints(t), holds: beyond(t) && Math.sign(t.gap) === Math.sign(old === "a" ? diff : -diff) };
  }
  if (o.ctl) {
    const c = measure(weeks, win, o.ctl, "all");
    if (!c.ok) out.warn.push("ctl");
    else {
      const net = diff - c.diff, w = r.w.df >= MIN_DF && c.w.df >= MIN_DF ? { v: r.w.v + c.w.v, df: Math.min(r.w.df, c.w.df) } : { v: null, df: 0 }, b = band(net, w, Math.min(r.ka, c.ka), Math.min(r.kb, c.kb));
      out.control = { a: c.A.med, b: c.B.med, diff: c.diff, net, ...(ints(b) ?? { lo: null, hi: null }), holds: beyond(b) && Math.sign(net) === Math.sign(diff) };
    }
  }
  // สรุป: ต่างจริงเมื่อเกินความแกว่งปกติและต่างอย่างน้อย 5 นาที
  if (ci === null) out.why.push("short");
  else if (!beyond(ci)) out.verdict = "unsure";
  else out.verdict = Math.abs(diff) < MIN_DIFF ? "same" : diff < 0 ? "down" : "up";
  if (["down", "up"].includes(out.verdict)) {
    if (!out.trend?.holds) out.why.push(far ? "far" : "trend");
    if (out.control && !out.control.holds) out.why.push("ctl");
    if (Math.min(A.used, B.used) < 4) out.why.push("early");
    out.why.push(...out.warn.filter(x => ["partial", "size", "quiet", "coverage", "mix"].includes(x)));
    if (o.unit === "20100") out.why.push("retro");
    if (!out.control) out.why.push("noctl"); // ไม่มีหน่วยเทียบ แยกไม่ออกจากเรื่องที่เกิดทั้ง รพ. ใช้กติกาเดียวกันทั้งสองแบบ
    out.trust = out.why.length ? "low" : "fair";
  }
  return out;
}
