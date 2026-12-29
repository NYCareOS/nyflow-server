// คอขวดตามเวลา: นับคนรอต่อช่วง 30 นาที หาขั้นตอนที่ค้าง ซ่อนเลขน้อย และเลือกช่วงที่จบแล้ว (ข้อมูลสมมติทั้งหมด)
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { BOTTLENECK_WORDS, buildBottleneck, foldRows, pick, segmentsOf, summarize } from "../nyflow-insight/app/bottleneck.mjs";
import { createPeriodStore, parseBottleneckPeriod, PeriodError } from "../nyflow-insight/app/period.mjs";
import { assertAggregate } from "../nyflow-insight/app/report.mjs";

const hm = m => Math.floor(m / 60) * 100 + m % 60, two = n => String(n).padStart(2, "0"), clock = m => `${two(Math.floor(m / 60))}:${two(m % 60)}`;
const row = (day, reg, hx, dr, more = {}) => ({ vstdttm: `${day} ${clock(reg)}`, cln: "10100", nrxtime: hx === null ? null : hm(hx), drxtime: dr === null ? null : hm(dr), lab_send_dt: null, lab_approve_dt: null, xr_rqttime: null, xr_xrytime: null, ...more });
const lab = (day, a, b) => ({ lab_send_dt: `${day} ${clock(a).replace(":", "")}`, lab_approve_dt: `${day} ${clock(b).replace(":", "")}` });
const MON = "2026-12-14", many = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const week = { from: MON, to: "2026-12-21", until: "2026-12-20", kind: "week" };
const parse = (s, today = "2026-12-29", open = today) => parseBottleneckPeriod(new URLSearchParams(s), today, open);

test("คนหนึ่งอยู่ขั้นตอนเดียว ช่วงต่อกันพอดีตั้งแต่ลงทะเบียนถึงตรวจเสร็จ", () => {
  assert.deepEqual(segmentsOf(row(MON, 480, 500, 600)).segs, [{ k: "hx", a: 480, b: 500 }, { k: "dr", a: 500, b: 600 }]);
  // แล็บ 510-560 ทับเอกซเรย์ 530-590: ช่วงที่ทับกันนับที่เอกซเรย์ เพราะเสร็จช้ากว่า
  const both = segmentsOf(row(MON, 480, 500, 620, { ...lab(MON, 510, 560), xr_rqttime: hm(530), xr_xrytime: hm(590) }));
  assert.deepEqual(both.segs, [{ k: "hx", a: 480, b: 500 }, { k: "dr", a: 500, b: 510 }, { k: "lab", a: 510, b: 530 }, { k: "xr", a: 530, b: 590 }, { k: "dr", a: 590, b: 620 }]);
  assert.deepEqual(segmentsOf(row(MON, 480, 500, 600, lab(MON, 450, 700))).segs, [{ k: "hx", a: 480, b: 500 }, { k: "lab", a: 500, b: 600 }], "ผลแล็บนอกช่วงตรวจถูกตัด");
});

test("เวลาหาย ย้อน หรือเกิน 8 ชั่วโมง ไม่ถูกนับเป็นคนรอ", () => {
  for (const [r, n] of [[row(MON, 480, null, 600), 0], [row(MON, 480, 470, 600), 0], [row(MON, 420, 430, 1000), 1], [row(MON, 480, 500, null), 1], [row(MON, 480, 500, 490), 1]]) {
    assert.equal(segmentsOf(r).complete, false);
    assert.equal(segmentsOf(r).segs.length, n);
  }
  assert.equal(segmentsOf({ vstdttm: null }), null);
});

test("คนรอเฉลี่ยต่อช่วง คอขวด และรอก่อนเปิด", () => {
  // 20 คนมา 07:00 ซักประวัติเสร็จ 08:00 ตรวจเสร็จ 10:15
  const c = summarize(foldRows(many(20, () => row(MON, 420, 480, 615))), week, true).clinics[0], v = c.days[0].mid;
  assert.deepEqual(v.wait.hx.slice(1, 5), [0, 20, 20, 0]);
  assert.deepEqual(v.wait.dr.slice(3, 10), [0, 20, 20, 20, 20, 10, 0]);
  assert.deepEqual(v.neck.slice(1, 10), [null, "hx", "hx", "dr", "dr", "dr", "dr", "dr", null]);
  assert.deepEqual(v.pre.slice(2, 9), [true, true, true, true, true, true, false]);
  assert.deepEqual([v.share.hx, v.share.dr, v.main], [31, 69, ["dr"]]);
  assert.equal(v.arr[2], 20);
  assert.equal(c.days[1].mid, null);
  assert.equal(c.days[1].off, 1);
  assert.equal(c.days[0].date, MON);
});

test("ชุดปกปิด: ปัดทีละ 5 รวม 0-4 เป็นช่องเดียว และรายวันไม่ส่งยอดคนเข้าออก", () => {
  const days = foldRows([...many(12, () => row(MON, 540, 600, 660)), ...many(3, () => row(MON, 720, 780, 840))]);
  const m = summarize(days, week, false), f = summarize(days, week, true), v = m.clinics[0].days[0].mid;
  assert.equal(v.wait.hx[6], 10);
  assert.equal(f.clinics[0].days[0].mid.wait.hx[6], 12);
  assert.equal(v.wait.hx[12], -3, "3 คนต้องไม่เห็น");
  assert.equal(v.wait.hx[0], -3, "ศูนย์กับ 1-4 ต้องหน้าตาเหมือนกัน");
  for (const x of [...v.all, ...Object.values(v.wait).flat()]) assert.ok(x === -3 || (x >= 5 && x % 5 === 0), String(x));
  assert.deepEqual([v.arr, v.in, v.out], [null, null, null]);
  assert.doesNotThrow(() => { assertAggregate(m, BOTTLENECK_WORDS); assertAggregate(f, BOTTLENECK_WORDS); });
  // คนเพิ่มจาก 1 เป็น 4 คน ชุดปกปิดต้องไม่ต่าง
  const small = n => JSON.stringify(summarize(foldRows([...many(12, () => row(MON, 540, 600, 660)), ...many(n, () => row(MON, 840, 855, 870))]), week, false).clinics[0].days[0].mid.wait);
  assert.equal(small(1), small(4));
});

test("เดือนใช้ค่ากลางกับวันแน่นสุด 3 เดือนใช้ 8 ใน 10 วัน และเว้นวันที่แทบไม่มีคน", () => {
  assert.deepEqual([pick([5, 1, 3], 0.5), pick([1, 2, 3, 4], 0.5), pick([1, 2, 3, 4, 5], 0.8), pick([1, 9, 3], 1)], [3, 2.5, 4, 9]);
  const mondays = ["2026-11-02", "2026-11-09", "2026-11-16", "2026-11-23", "2026-11-30"], sizes = [20, 40, 60, 30, 2];
  const days = foldRows(mondays.flatMap((d, i) => many(sizes[i], () => row(d, 540, 600, 660))));
  const p = { from: "2026-11-01", to: "2026-12-01", until: "2026-11-30" };
  const mon = summarize(days, { ...p, kind: "month" }, true).clinics[0].days[0];
  assert.deepEqual([mon.days, mon.off, mon.date, mon.mid.wait.hx[6], mon.high.wait.hx[6]], [4, 1, null, 35, 60]);
  assert.equal(summarize(days, { ...p, kind: "quarter" }, true).clinics[0].days[0].high.wait.hx[6], 60);
  assert.equal(summarize(days, { ...p, kind: "month" }, false).clinics[0].days[0].mid.arr[6], 35);
});

test("เลือกได้เฉพาะช่วงที่จบแล้ว และ 3 เดือนนับย้อนจากเดือนที่เลือก", () => {
  assert.deepEqual((({ kind, from, to, until }) => [kind, from, to, until])(parse("month=2026-11&months=3")), ["quarter", "2026-09-01", "2026-12-01", "2026-11-30"]);
  assert.equal(parse("month=2026-01&months=3").from, "2025-11-01");
  assert.notEqual(parse("month=2026-11&months=3").key, parse("month=2026-11").key);
  for (const s of ["month=2026-12", "month=2026-12&months=3", "week=2026-12-28", "date=2026-12-29"]) assert.throws(() => parse(s), /ยังไม่จบ/, s);
  for (const s of ["month=2026-11&months=2", "week=2026-12-14&months=3", "months=3", "month=2020-02&months=3"]) assert.throws(() => parse(s), PeriodError, s);
});

test("ถามฐานทีละเดือน ไม่มี HN ในคำสั่ง และไม่มีสิทธิ์อ่านเวลาแล้วบอกตรง ๆ", async () => {
  const asked = [];
  await buildBottleneck(async (sql, v) => { asked.push(v); assert.doesNotMatch(sql, /\bhn\b/i); return []; }, parse("month=2026-11&months=3"));
  assert.deepEqual(asked, [["2026-09-01", "2026-10-01"], ["2026-10-01", "2026-11-01"], ["2026-11-01", "2026-12-01"]]);
  const denied = async () => { throw Object.assign(new Error("x"), { code: "ER_COLUMNACCESS_DENIED_ERROR" }); };
  assert.deepEqual((await buildBottleneck(denied, week)).masked, { ok: false, reason: "no_time_columns" });
  await assert.rejects(buildBottleneck(async () => { throw Object.assign(new Error("x"), { code: "ETIMEDOUT" }); }, week));
});

test("ขอช่วงเดียวกันซ้ำถามฐานครั้งเดียว", async () => {
  let n = 0;
  const s = createPeriodStore({ words: BOTTLENECK_WORDS, queryBottleneck: async p => { n++; return buildBottleneck(async () => many(12, () => row(MON, 540, 600, 660)), p); } });
  const p = parse("week=2026-12-14"), [a, b] = await Promise.all([s.getBottleneckPair(p), s.getBottleneckPair(p)]);
  assert.equal(a, b);
  await s.getBottleneckPair(p);
  assert.equal(n, 1);
});

test("หน้าเว็บ: ผังเต็ม บรรทัดสรุป และข้อความช่วงที่ยังไม่จบ", async () => {
  const days = foldRows(many(40, i => row(MON, 540, 600, 603 + 3 * i))), win = {}, el = () => ({ innerHTML: "", querySelector: () => null, querySelectorAll: () => [] });
  let calls = 0;
  const fetch = async () => { calls++; return { ok: true, status: 200, json: async () => ({ bottleneck: summarize(days, week, false) }) }; };
  vm.runInNewContext(readFileSync(new URL("../nyflow-insight/app/public/bottleneck.js", import.meta.url), "utf8"), { window: win, fetch, setTimeout });
  const ctx = { clinic: "10100", kind: "week", query: "week=2026-12-14", full: false, hasWeek: true }, a = el(), b = el(), wait = () => new Promise(r => setTimeout(r, 5));
  win.nyflowNeck.show(a, ctx); win.nyflowNeck.line(b, ctx); await wait();
  assert.equal(calls, 1);
  assert.match(b.innerHTML, /จันทร์ 14 ธ\.ค\. 10:00–11:30 น\. ติดที่พบแพทย์ สูงสุดราว 35 คน/);
  assert.match(a.innerHTML, /อาจเป็นวันหยุด/);
  assert.match(a.innerHTML, /วันจันทร์ 14 ธ\.ค\. ติดที่พบแพทย์มากสุด/);
  assert.doesNotMatch(a.innerHTML, /undefined|NaN|null|-3/);
  win.nyflowNeck.show(a, { ...ctx, unfinished: true }); assert.match(a.innerHTML, /เฉพาะช่วงที่จบแล้ว/);
  win.nyflowNeck.show(a, { ...ctx, clinic: "20100" }); assert.match(a.innerHTML, /รอบแรกมีเฉพาะ/);
  assert.equal(calls, 1);
});

/** หน้าเว็บจริงกับ report.js จริง: reply(url) ให้คำตอบของ server ตามที่แต่ละข้อทดสอบต้องการ */
function screen(reply) {
  const win = {}, asked = [], read = f => readFileSync(new URL(`../nyflow-insight/app/public/${f}`, import.meta.url), "utf8"), el = { innerHTML: "", on: {}, querySelectorAll: () => [], querySelector: q => ({ addEventListener: (_, f) => { el.on[q] = f; } }) };
  const box = vm.createContext({ window: win, document: {}, Intl, setTimeout, fetch: async u => { asked.push(u); const b = reply(u, asked); return { ok: !b.error, status: b.error ? 500 : 200, json: async () => b }; } });
  for (const f of ["report.js", "bottleneck.js"]) vm.runInContext(read(f), box);
  const R = win.nyflowReport; let make = null;
  R.info = { version: "9.9.9-test", sample: true };
  const bar = R.bar; R.bar = (f, ...a) => { make = f; return bar(f, ...a); };
  return { el, asked, R, wait: () => new Promise(r => setTimeout(r, 5)), show: c => win.nyflowNeck.show(el, { clinic: "10100", kind: "week", query: "week=2026-12-14", full: false, hasWeek: true, ...c }), get make() { return make; }, csv: () => R.csv(R.finish(make())) };
}
const kinds = h => [...h.matchAll(/data-rep="(\w+)"/g)].map(m => m[1]);
const WEEK = foldRows([...many(42, i => row(MON, 540, 600, 603 + 3 * i)), ...many(3, () => row(MON, 840, 855, 900))]);
const answer = full => ({ full, fetchedAt: "2026-12-29 11:05", bottleneck: summarize(WEEK, week, full) });

test("ออกรายงานคอขวด: PDF มีครบทุกส่วน CSV มีทุกช่วง และไม่ส่งรหัสภายใน", async () => {
  const s = screen(() => answer(false));
  s.show(); await s.wait();
  assert.deepEqual(kinds(s.el.innerHTML), ["pdf", "csv", "png"]);
  const d = s.make(), t = s.R.plain(s.R.paper(s.R.finish(d)));
  for (const w of ["แน่นสุดวันจันทร์ 14 ธ.ค. 09:00–09:30 น. รอราว 40 คน", "ส่วนใหญ่รอซักประวัติ ซึ่งยังไม่เปิด", "คอขวดรายวัน", "10:00–11:30 พบแพทย์", "แยกขั้นตอนของวันที่แน่นสุด: วันจันทร์ 14 ธ.ค.", "อาจเป็นวันหยุด", "ยังไม่มีรอรับยา", "รวมเวลาที่กำลังตรวจ", "ตั้งแต่ 10 คนขึ้นไป", "ข้อมูลสมมติ"]) assert.ok(t.includes(w), w);
  assert.doesNotMatch(d.body + d.chart, /undefined|NaN|null|>-3|Infinity/);
  assert.equal(d.file, "NYFlow-คอขวดตามเวลา-OPD-2026-12-14_2026-12-20");
  assert.equal(d.rows.length, 20 * 6 + 4, "วันเดียวที่มีข้อมูล 20 ช่วง × 6 ตัวเลข และวันว่างวันละแถว");
  for (const r of d.rows) if (r.metric.startsWith("คนรอ")) assert.ok(r.val[0] === "" ? /น้อยกว่า 5|ไม่มีข้อมูล/.test(r.val[1]) : r.val[0] >= 5 && r.val[0] % 5 === 0, String(r.val));
  assert.deepEqual(Array.from(d.rows.find(r => r.part === "จันทร์ 10:00–10:30" && r.metric === "คอขวด").val), ["พบแพทย์", "คอขวด"]);
  assert.doesNotMatch(s.csv(), /,-3,|undefined|NaN/);
});

test("ออกรายงานคอขวดจากโหมดเลขเต็ม: ไฟล์เหมือนโหมดปกปิดทุกตัว และไม่มีชุดปกปิดก็ไม่มีปุ่ม", async () => {
  const m = screen(() => answer(false)), f = screen(u => answer(u.includes("/full/")));
  m.show(); await m.wait();
  f.show({ full: true }); await f.wait(); await f.wait();
  assert.match(f.el.innerHTML, /รอ 42 คน/, "หน้าจอเป็นเลขเต็ม");
  assert.match(f.el.innerHTML, /ไฟล์ส่งออกยังเป็นแบบปกปิดเสมอ/);
  assert.equal(JSON.stringify(f.make()), JSON.stringify(m.make()));
  // ชุดปกปิดโหลดไม่ได้: ไม่มีปุ่ม ไม่วนถามเอง กดลองใหม่แล้วจึงกลับมา
  let down = true;
  const e = screen(u => (u.includes("/full/") ? answer(true) : down ? { error: "x" } : answer(false)));
  e.show({ full: true }); await e.wait(); await e.wait();
  assert.deepEqual(kinds(e.el.innerHTML), []);
  assert.match(e.el.innerHTML, /ปิดการส่งออกไว้ชั่วคราว/);
  assert.equal(e.asked.length, 2);
  down = false; e.el.on["#nkRepRetry"](); await e.wait();
  assert.deepEqual(kinds(e.el.innerHTML), ["pdf", "csv", "png"]);
  // server ตอบเลขเต็มมาในช่องปกปิด ต้องไม่ยอมออกไฟล์
  const bad = screen(() => answer(true));
  bad.show({ full: true }); await bad.wait(); await bad.wait();
  assert.deepEqual(kinds(bad.el.innerHTML), []);
});

test("ออกรายงานคอขวด: รายเดือน CSV มีทั้งวันปกติและวันที่แน่น ช่วงที่ยังไม่จบหรือไม่มีสิทธิ์ไม่มีปุ่ม", async () => {
  const mondays = ["2026-11-02", "2026-11-09", "2026-11-16"], days = foldRows(mondays.flatMap((d, i) => many(20 * (i + 1), () => row(d, 540, 600, 660))));
  const month = { from: "2026-11-01", to: "2026-12-01", until: "2026-11-30", kind: "month" }, s = screen(() => ({ full: false, fetchedAt: "2026-12-29 11:05", bottleneck: summarize(days, month, false) }));
  s.show({ kind: "month", query: "month=2026-11" }); await s.wait();
  const d = s.make(), of = f => d.rows.find(r => r.part === "จันทร์ 09:00–09:30" && r.metric === "คนรอ: ซักประวัติ" && r.filter.startsWith(f)).val[0];
  assert.deepEqual([of("วันปกติ"), of("วันที่แน่น")], [40, 60]);
  assert.ok(d.rows.some(r => r.metric === "คนมาถึง"));
  const no = screen(() => answer(false));
  no.show({ unfinished: true }); assert.deepEqual(kinds(no.el.innerHTML), []);
  no.R.info = null; no.show(); await no.wait();
  assert.deepEqual(kinds(no.el.innerHTML), []);
});
