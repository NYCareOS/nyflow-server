// รายสัปดาห์ที่เลือกเอง: หาวัน จ.-อา., ตัดจันทร์ 06:00 น., และห้ามไล่กลุ่ม 1-4 ได้ (ข้อมูลสมมติทั้งหมด)
import test from "node:test";
import assert from "node:assert/strict";
import { createPeriodStore, parsePeriod, PeriodError } from "../nyflow-insight/app/period.mjs";
import { hideCounts, openWeek, openWeekOut, pickedWeekOut, round5, roughPeriod } from "../nyflow-insight/app/publish.mjs";
import { addDays, buildReport, buildReportWithFull, wordsFor } from "../nyflow-insight/app/report.mjs";
import { buildJourneyWithFull, JOURNEY_WORDS } from "../nyflow-insight/app/journey.mjs";

const WARDS = [{ code: "02", label: "Ward1", beds: 40 }, { code: "03", label: "Ward2", beds: 40 }];
const WORDS = new Set([...wordsFor(WARDS), ...JOURNEY_WORDS]);
const parse = (s, today = "2026-12-25", open) => parsePeriod(new URLSearchParams(s), today, open);

test("เลือกวันใดในสัปดาห์ก็ได้ จ.-อา. เดียวกัน รวมสัปดาห์คร่อมเดือนและคร่อมปี", () => {
  for (const [monday, today] of [["2026-10-26", "2026-12-25"], ["2026-11-30", "2026-12-25"], ["2026-12-28", "2027-01-20"], ["2024-02-26", "2026-12-25"]]) {
    for (let i = 0; i < 7; i++) {
      assert.deepEqual(parse("week=" + addDays(monday, i), today), {
        kind: "week", key: "week:" + monday, label: "week " + monday, from: monday, to: addDays(monday, 7), until: addDays(monday, 6), includesToday: false, partial: false,
      });
    }
    assert.notEqual(parse("week=" + addDays(monday, 7), today).from, monday);
  }
});

test("สัปดาห์ที่ยังไม่จบมีถึงวันนี้ และจบเมื่อพ้นจันทร์ 06:00 น.", () => {
  const cur = parse("week=2026-12-25");
  assert.deepEqual([cur.from, cur.until, cur.to, cur.includesToday, cur.partial], ["2026-12-21", "2026-12-25", "2026-12-26", true, true]);
  assert.equal(parse("week=2026-12-27", "2026-12-27").partial, true);
  assert.equal(parse("week=2026-12-21", "2026-12-28", "2026-12-27").partial, true, "จันทร์ก่อน 06:00 ยังไม่จบ");
  assert.equal(parse("week=2026-12-21", "2026-12-28", "2026-12-28").partial, false);
  assert.equal(openWeek(cur), true);
  assert.equal(openWeek(parse("week=2026-12-14")), false);
  assert.equal(openWeek(parse("month=2026-12")), false, "เดือนที่ยังไม่จบใช้กติกาเดิม");
  assert.equal(roughPeriod(parse("week=2026-12-14")), true);
});

test("ปฏิเสธสัปดาห์ในอนาคต เก่าเกิน ผิดรูป หรือส่งมาหลายแบบพร้อมกัน", () => {
  for (const bad of ["week=2026-12-28", "week=2019-12-31", "week=2026-02-30", "week=2026-W50", "week=2026-12-14&date=2026-12-14", "week=2026-12-14&month=2026-12"]) {
    assert.throws(() => parse(bad), PeriodError, bad);
  }
  assert.equal(parse("week=2026-12-27").from, "2026-12-21", "วันที่ยังไม่ถึงแต่อยู่ในสัปดาห์นี้ใช้ได้");
  assert.equal(parse("week=2020-01-01").from, "2019-12-30");
});

/** ผู้ป่วยนอกสมมติรายวัน มีทั้งช่องใหญ่และช่อง 1-4 */
function hospital(seed) {
  let a = seed * 7919 + 1;
  const R = n => { a = (a * 48271) % 2147483647; return a % n; };
  return Object.fromEntries(Array.from({ length: 14 }, (_, i) => [addDays("2026-12-14", i), {
    v: [["10100", 60], ["20100", 25], ["z0200", 5], ["40100", 9]].flatMap(([c, m]) => Array.from({ length: R(m) + (m > 20 ? 20 : 0) }, () => ({ c, h: 7 + R(10), s: [1, 1, 1, 4, 3][R(5)], a: R(3) === 0 }))),
    in: [R(8), R(4)], out: [R(8), R(4)],
  }]));
}
const count = (rows, key) => [...rows.reduce((m, x) => { const k = JSON.stringify(key(x)); return m.set(k, (m.get(k) || 0) + 1); }, new Map())].map(([k, n]) => ({ ...JSON.parse(k), n }));
const query = T => async (sql, p) => {
  const days = Object.keys(T).filter(d => d >= p[0] && d < p[1]), v = days.flatMap(d => T[d].v.map(x => ({ ...x, d })));
  if (/DATEDIFF/.test(sql)) return [{ w: "02", n: 23, old: 0 }, { w: "03", n: 3, old: 0 }];
  if (/FROM ipt/.test(sql)) return WARDS.map((w, i) => ({ w: w.code, n: days.reduce((s, d) => s + T[d][/i\.rgtdate>=\?/.test(sql) ? "in" : "out"][i], 0), old: 0 })).filter(x => x.n);
  if (/HOUR/.test(sql)) return count(v, ({ d, h, c }) => ({ d, h, c }));
  if (/THEN 'OPD'/.test(sql)) return count(v, ({ c, s }) => ({ g: { 10100: "OPD", 20100: "ER" }[c] || "OTHER", s }));
  if (/oapp/.test(sql)) return days.map(d => ({ d, a: T[d].v.filter(x => x.a).length, n: T[d].v.length }));
  return /q4u_queue|optriage/.test(sql) ? [] : [{ v: 0, r: 0, t: 0 }];
};
const visitRows = (T, p) => Object.keys(T).filter(d => d >= p.from && d < p.to).flatMap(d => T[d].v.map((x, i) => ({ vstdttm: `${d} ${String(x.h).padStart(2, "0")}:00`, cln: x.c, ovstost: 1, nrxtime: x.h * 100 + 10 + (i % 40), drxtime: x.h * 100 + 55, has_lab: 0, has_xr: 0, rx_prtdttm: `${d} ${String(x.h).padStart(2, "0")}:${15 + ((i * 7 + x.h) % 44)}` })));
const storeOf = (T, mode = "round5") => createPeriodStore({
  mode, words: WORDS,
  queryReport: async p => ({ ...await buildReportWithFull(query(T), p.from, p.to, WARDS, () => {}, null, p.kind !== "day"), fetchedAt: "2026-12-25 14:00" }),
  queryJourney: async (p, rep, merge) => ({ ...await buildJourneyWithFull(async () => visitRows(T, p), p.from, p.to, () => {}, rep, merge), fetchedAt: "2026-12-25 14:00" }),
  queryErLink: async () => ({ masked: { on: true, ok: true, n: 37 }, full: { on: true, ok: true, n: 37 } }),
});
const clinic = (r, id) => r.clin.find(c => c.id === id);

test("เลขเต็ม: 7 วันรวมกันต้องเท่ากับยอดสัปดาห์ทุกหน่วย และค่ากลางคิดจากรายครั้งทั้งสัปดาห์", async () => {
  const T = hospital(3), store = storeOf(T), week = parse("week=2026-12-17"), rep = (await store.getReportPair(week)).full, jr = (await store.getJourneyPair(week)).full;
  const days = await Promise.all(Array.from({ length: 7 }, (_, i) => i).map(i => buildReportWithFull(query(T), addDays(week.from, i), addDays(week.from, i + 1), WARDS)));
  for (const c of rep.clin) {
    assert.equal(c.n, days.reduce((s, d) => s + clinic(d.full, c.id).n, 0), c.id);
    assert.deepEqual(c.day, days.map(d => clinic(d.full, c.id).n), c.id);
  }
  // คิดซ้ำแบบแยก: เรียงนาทีทุกครั้งของทั้งสัปดาห์แล้วหาตัวกลาง
  const minutes = visitRows(T, week).filter(x => x.cln === "10100").map(x => Number(x.rx_prtdttm.slice(-2))).sort((a, b) => a - b), mid = minutes.length / 2;
  const want = Math.round(minutes.length % 2 ? minutes[Math.floor(mid)] : (minutes[mid - 1] + minutes[mid]) / 2), got = jr.clinics.find(c => c.id === "10100");
  assert.equal(got.n, minutes.length);
  assert.equal(got.overall.regToRx.med, want);
});

test("แบบปกปิด สัปดาห์ที่จบแล้ว: ปัดทีละ 5 ทั้งหน้า และไม่แสดงรับใหม่/จำหน่ายของหอ", async () => {
  for (let seed = 1; seed <= 20; seed++) {
    const { masked: r } = await storeOf(hospital(seed)).getReportPair(parse("week=2026-12-14"));
    assert.equal(r.rounded, true);
    const all = [...r.clin.flatMap(c => [c.n, ...c.day, ...c.hr]), ...Object.values(r.out).flat(), ...r.appt.flat(), r.total.appt, ...r.ward.rows.map(x => x[1])];
    assert.ok(all.every(n => n < 0 ? n !== -1 : n > 0 && n % 5 === 0), JSON.stringify(all));
    assert.ok(r.ward.rows.every(x => x[2] === 40 && x[3] === -2 && x[4] === -2));
  }
});

test("แบบปกปิด สัปดาห์ที่ยังไม่จบ: เห็นจำนวนได้เฉพาะยอดรายวันที่ปัดทีละ 5 และยอดที่บวกจากยอดนั้น", async () => {
  for (let seed = 1; seed <= 20; seed++) {
    const T = hospital(seed);
    for (let i = 0; i < 6; i++) {
      const today = addDays("2026-12-21", i), p = parse("week=" + today, today), store = storeOf(T), { masked: r } = await store.getReportPair(p);
      assert.deepEqual([r.rounded, r.countsHidden], [true, true]);
      for (const c of r.clin) {
        const real = r.days.map(d => T[d].v.filter(x => c.id === "all" || (c.id === "other" ? !["10100", "20100", "z0200", "40100"].includes(x.c) : x.c === c.id)).length), known = c.day.reduce((a, n) => a + (n > 0 ? n : n === -3 ? 2 : 0), 0);
        c.day.forEach((n, k) => assert.ok(n === -2 || n === (real[k] < 5 ? -3 : round5(real[k])), `${today} ${c.id} ${c.day} | ${real}`));
        assert.ok(c.n < 0 || c.n === 5 * Math.round(known / 5), `${today} ${c.id}: ${c.n} ไม่ได้มาจากยอดรายวันที่ปัดแล้ว`);
        assert.ok(c.hr.every(n => n === -2), "จำนวนรายชั่วโมงต้องซ่อน");
      }
      assert.ok(Object.values(r.out).flat().every(n => n === -2));
      assert.deepEqual(r.ward.rows.map(x => x.slice(1)), [[-2, 40, -2, -2], [-2, 40, -2, -2]]);
      const jr = await store.getJourneyPair(p);
      assert.ok(jr.masked.clinics.every(c => c.n === -2), "เส้นทางผู้ป่วยต้องซ่อนจำนวน");
      assert.ok(jr.masked.clinics.some(c => c.overall?.regToRx.med > 0), "แต่ยังเห็นค่ากลาง");
      assert.equal(jr.erLinkMasked.n, -2);
      assert.ok(jr.full.clinics.find(c => c.id === "10100").n >= 20 && jr.erLinkFull.n === 37, "โหมดเลขเต็มยังตรง");
    }
  }
});

test("ค่าตั้ง exact แสดงตรงตามเดิม และตัวซ่อนไม่แก้ของเดิม", async () => {
  const T = hospital(5), raw = await buildReport(query(T), "2026-12-21", "2026-12-26", WARDS, () => {}, null, true), copy = structuredClone(raw);
  for (const f of [openWeekOut, pickedWeekOut]) {
    assert.deepEqual(f(raw, "exact"), { ...raw, rounded: false });
    assert.equal(f(null, "round5"), null);
    f(raw, "round5");
    assert.deepEqual(raw, copy);
  }
  assert.deepEqual(hideCounts([0, -1, 7]).every(n => n === -2), true);
  assert.equal(round5(7), 5);
});
