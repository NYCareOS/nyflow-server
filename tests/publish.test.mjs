// กันการลบเลขระหว่างหน้า: สัปดาห์ที่จบแล้วเผยแพร่ชุดเดียว ยอดวันนี้ปัดทีละ 5 ข้อมูลสมมติทั้งหมด
import test from "node:test";
import assert from "node:assert/strict";
import { keepState, lastWeek, roughPeriod, round5, scanWeekDue, share5, todayOut, weekDue, weekOut, weekReady } from "../nyflow-insight/app/publish.mjs";
import { scanView, scanWeekOf } from "../nyflow-insight/app/scan.mjs";
import { assertAggregate } from "../nyflow-insight/app/report.mjs";
import { shareOut } from "../nyflow-insight/app/suppress.mjs";
import { overview } from "../nyflow-insight/app/overview.mjs";

const WEEK = { from: "2026-12-14", until: "2026-12-20" }, due = o => weekDue({ week: null, now: "2026-12-21 06:00", latest: "2026-12-21 05:58", lag: 0, lagMax: 15, ...o });

test("สัปดาห์ล่าสุดคือจันทร์ถึงอาทิตย์ที่จบแล้วเสมอ รวมข้ามปี", () => {
  for (const d of ["21", "22", "23", "24", "25", "26", "27"]) assert.deepEqual(lastWeek("2026-12-" + d), WEEK, d);
  assert.deepEqual(lastWeek("2026-12-28"), { from: "2026-12-21", until: "2026-12-27" });
  assert.deepEqual(lastWeek("2027-01-04"), { from: "2026-12-28", until: "2027-01-03" });
});

test("สัปดาห์ที่เผยแพร่แล้วไม่ถูกคิดใหม่จนกว่าสัปดาห์ถัดไปจะจบ", () => {
  assert.deepEqual(due(), WEEK);
  for (const now of ["2026-12-21 06:05", "2026-12-23 12:00", "2026-12-27 23:59", "2026-12-28 05:59"]) assert.equal(due({ week: WEEK, now, latest: now }), null, now);
  assert.deepEqual(due({ week: WEEK, now: "2026-12-28 06:00", latest: "2026-12-28 05:59" }), { from: "2026-12-21", until: "2026-12-27" });
});

test("ยังไม่เผยแพร่ก่อนจันทร์ 6 โมง หรือเมื่อฐานสำรองยังมาไม่ถึง", () => {
  assert.equal(due({ now: "2026-12-21 05:59" }), null);
  assert.equal(due({ latest: "2026-12-20 23:59" }), null);
  assert.equal(due({ latest: "1000-01-01 00:00" }), null);
  assert.equal(due({ lag: 901 }), null);
  assert.equal(due({ lag: -1 }), null);
  assert.deepEqual(due({ lag: null }), WEEK, "ไม่รู้ lag ให้ดูรายการล่าสุดแทน");
});

test("ดึงได้ไม่ครบ: วันจันทร์คงสัปดาห์ก่อน พ้นวันจันทร์จึงแสดงเท่าที่มี", () => {
  const full = { ...WEEK, missing: [], balanced: true }, part = { ...full, missing: ["lab"] }, r = o => weekReady({ old: {}, week: full, journey: {}, day: "2026-12-21", ...o });
  assert.equal(r(), true);
  assert.equal(r({ week: part }), false);
  assert.equal(r({ journey: null }), false);
  assert.equal(r({ week: part, old: null }), true);
  assert.equal(r({ week: part, day: "2026-12-22" }), true);
});

test("ช่วงที่เลือกเอง: ปัดทั้งหน้าเมื่อเป็นรายวัน เดือนที่ยังไม่จบ หรือเดือนที่ลงตัวเป็นสัปดาห์พอดี", () => {
  assert.equal(roughPeriod({ kind: "day", partial: false, from: "2026-12-14", until: "2026-12-14" }), true);
  assert.equal(roughPeriod({ kind: "month", partial: true, from: "2026-12-01", until: "2026-12-25" }), true);
  const whole = []; // เดือนที่จบแล้วและยอดเท่ากับสี่สัปดาห์ จ.-อา. บวกกันพอดี
  for (let y = 2020; y <= 2031; y++) for (let m = 0; m < 12; m++) {
    const day = d => new Date(d).toISOString().slice(0, 10), from = day(Date.UTC(y, m, 1)), until = day(Date.UTC(y, m + 1, 0));
    if (roughPeriod({ kind: "month", partial: false, from, until })) whole.push(from.slice(0, 7));
  }
  assert.deepEqual(whole, ["2021-02", "2027-02"]);
});

test("ปัดทีละ 5: 0 กับ 1-4 ออกมาเหมือนกัน และเปอร์เซ็นต์ไม่บอกว่ามีฝั่งที่เป็น 0", () => {
  assert.deepEqual([-2, -1, 0, 5, 7, 8, 12, 13, 203].map(n => round5(n)), [-2, -3, -3, 5, 5, 10, 10, 15, 205]);
  assert.deepEqual([[63, 0], [88, 1], [47, -1], [2, 0], [99, 0], [0, 0], [100, 0], [null, 0], [42, 2]].map(([pct, bound]) => { const x = share5({ pct, bound, hid: false }); return [x.pct, x.bound, x.hid]; }),
    [[65, 2, false], [85, 1, false], [50, -1, false], [5, 2, false], [95, 2, false], [null, 0, true], [null, 0, true], [null, 0, true], [42, 2, false]]);
});

const today = { from: "2026-12-23", clin: [{ id: "all", n: 203, hr: [7, -1, 0] }], wait: [11, 12, 13, -1, 0], er: [["3", 23, 6]], balanced: true, missing: [], ward: { used: 73, rows: [["Ward1", 33, 41, 8, -1], ["LR", 0, null, 0, 0]] },
  clinics: [{ n: 87, overall: { regToRx: { med: 83, p25: 61, p75: 97, iqr: 36, p80: 111 }, rx120: { pct: 63, bound: 0, hid: false, over: 32 } }, newBox: 17, heatmap: [{ h: 8, n: 21 }], bottlenecks: { peakHour: 9, peakN: 22 } }] };
test("ปัดทุกยอดของวันนี้รวมช่องที่เพิ่มทีหลัง แต่ไม่แตะนาที ชั่วโมง และจำนวนเตียงที่มี", () => {
  const copy = structuredClone(today), o = todayOut(today, "round5"), c = o.clinics[0];
  assert.deepEqual(today, copy, "ต้องไม่แก้ของเดิม");
  assert.equal(o.rounded, true);
  assert.deepEqual([o.clin[0].n, o.clin[0].hr, o.wait, o.er], [205, [5, -3, -3], [10, 10, 15, -3, -3], [["3", 25, 5]]]);
  assert.deepEqual(o.ward, { used: 75, rows: [["Ward1", 35, 41, 10, -3], ["LR", -3, null, -3, -3]] });
  assert.deepEqual([c.overall.regToRx, c.overall.rx120, c.newBox, c.heatmap, c.bottlenecks], [today.clinics[0].overall.regToRx, { pct: 65, bound: 2, hid: false, over: 30 }, 15, [{ h: 8, n: 20 }], { peakHour: 9, peakN: 20 }]);
  assert.deepEqual(todayOut(today, "exact"), { ...today, rounded: false });
  assert.equal(todayOut(null, "round5"), null);
});

test("จอภาพรวมรวมได้ยอดที่ปัดแล้วและบอกว่าปัด", () => {
  const o = overview(todayOut(today, "round5"), { fetchedAt: "2026-12-23 10:00", now: "2026-12-23 10:03" }, false);
  assert.deepEqual([o.rounded, o.visits[0]], [true, 205]);
});

test("เปลี่ยนค่าตั้ง: ทิ้งเฉพาะของวันนี้ สัปดาห์ที่เผยแพร่แล้วคงชุดเดิม", () => {
  const old = { mode: "exact", week: WEEK, journeyWeek: { a: 1 }, scanWeek: WEEK, today, journeyToday: {}, fetchedAt: "2026-12-23 10:00" };
  assert.equal(keepState(old, "exact"), old);
  assert.deepEqual(keepState(old, "round5"), { ...old, mode: "round5", today: null, journeyToday: null, fetchedAt: null });
});

test("สัปดาห์ของเครื่องสแกน: รอจับคู่ให้หมดก่อน คัดครั้งเดียว ผลที่มาทีหลังไม่ทำให้เลขเปลี่ยน", () => {
  assert.equal(scanWeekDue({ scanWeek: null, week: WEEK, waiting: ["2026-12-20"] }), null);
  assert.deepEqual(scanWeekDue({ scanWeek: null, week: WEEK, waiting: ["2026-12-21"] }), WEEK);
  assert.equal(scanWeekDue({ scanWeek: WEEK, week: WEEK, waiting: [] }), null);
  assert.equal(scanWeekDue({ scanWeek: null, week: null, waiting: [] }), null);
  const row = n => ({ n, med: 12, p25: 8, p75: 20, p80: 22, miss: 0, bad: 0, dup: 0 }), rep = n => ({ updatedAt: "2026-12-23 10:00", days: { "2026-12-20": { pharmacy: row(n) }, "2026-12-23": { pharmacy: row(23) } } });
  const total = n => ({ "2026-12-20": Array(n).fill(90), "2026-12-23": Array(23).fill(90) }), week = scanWeekOf(WEEK, rep(41), {}, total(41));
  assertAggregate({ week }, new Set(["pharmacy", "er"]));
  const v = scanView("ok", ["pharmacy"], rep(44), "2026-12-23", { total: total(44), week, round: round5 });
  assert.deepEqual([v.days.at(-2).pharmacy.n, v.receive.week.n], [40, 41], "ยอดรวมสัปดาห์เป็นเลขเดิมไม่ปัด รายวันปัด");
  assert.deepEqual([v.days.at(-1).pharmacy.n, v.days.at(-1).pharmacy.med, v.receive.today.n, v.receive.today.med], [25, 12, 25, 90]);
  const e = scanView("ok", ["pharmacy"], rep(44), "2026-12-23", { total: total(44), week });
  assert.equal(e.days.at(-2).pharmacy.n, 41, "ตั้งเป็นยอดตรง: รายวันกลับเป็นเลขเดิม");
  assert.ok(!JSON.stringify(v).includes("23,"), "เลขตรงของวันนี้ต้องไม่หลุด");
});

test("สัปดาห์ที่จบแล้ว: ยอดรวมตรงทุกตัว ปัดเฉพาะรายวัน และเปลี่ยนค่าตั้งแล้วได้เลขเดิมคืน", () => {
  const week = { ...WEEK, clin: [{ id: "all", n: 131, hr: [7, -1, 0], day: [63, 4, 0, -1, -2, 61, 3] }], appt: [[33, 28, 5], [2, 1, 1]], total: { appt: 29 } }, copy = structuredClone(week);
  const o = weekOut(week, "round5");
  assert.deepEqual(week, copy, "ต้องไม่แก้ชุดที่เก็บไว้");
  assert.deepEqual(o, { ...week, dayRounded: true, clin: [{ id: "all", n: 131, hr: [7, -1, 0], day: [65, 5, -3, -3, -2, 60, 5] }], appt: [[35, 30, 5], [5, 5, 5]] });
  assert.deepEqual(weekOut(week, "exact"), { ...week, dayRounded: false });
  assert.equal(weekOut(null, "round5"), null);
});

test("โหมดรวม 0–4: ฝั่งที่เป็น 0 กับฝั่งที่มี 1-4 ได้คำตอบที่ตีความเหมือนกัน", () => {
  const out = (yes, no) => shareOut(yes, no, 0, true), all = n => [0, 1, 2, 3, 4].map(few => [out(n - few, few), out(few, n - few)]);
  for (const n of [9, 10, 23, 60, 203]) for (const [a, b] of all(n)) {
    assert.deepEqual([a, b], all(n)[0], `รวม ${n} ครั้ง`);
    assert.ok(a.hid || (a.bound === 1 && b.bound === -1), `รวม ${n} ครั้ง ต้องเป็น "อย่างน้อย" หรือ "ไม่เกิน"`);
  }
  for (let n = 0; n < 9; n++) for (let yes = 0; yes <= n; yes++) assert.deepEqual(out(yes, n - yes), { pct: null, bound: 0, hid: true }, `${yes}/${n}`);
});

test("สแกนที่ไม่มีเลยกับมี 1-4 ครั้ง ส่งออกไปเหมือนกันทุกช่อง ทั้งวันนี้และรายวันของสัปดาห์", () => {
  const row = n => ({ n, med: n ? 12 : null, p25: n ? 8 : null, p75: n ? 20 : null, p80: n ? 22 : null, miss: 0, bad: 0, dup: 0 });
  const view = n => { const days = n === null ? {} : { "2026-12-20": { pharmacy: row(n) }, "2026-12-23": { pharmacy: row(n) } }, rep = { updatedAt: "2026-12-23 10:00", days }, total = { "2026-12-20": Array(n ?? 0).fill(90), "2026-12-23": Array(n ?? 0).fill(90) };
    const v = scanView("ok", ["pharmacy"], rep, "2026-12-23", { total, week: scanWeekOf(WEEK, rep, {}, total), round: round5 }); return { days: v.days, today: v.receive.today }; };
  for (const n of [0, 1, 4]) assert.deepEqual(view(n), view(null), `สแกน ${n} ครั้ง`);
  assert.equal(view(4).days.at(-1).pharmacy.n, -3);
  assert.equal(view(5).days.at(-1).pharmacy.n, 5);
});
