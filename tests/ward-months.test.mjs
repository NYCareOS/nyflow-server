// รายงานรายเดือน: เก็บไว้หลายเดือนที่ต่อกันแล้วต้องหากลุ่ม 1-4 ของหอผู้ป่วยไม่ได้ และเลขเต็มต้องไม่เปลี่ยน (ข้อมูลสมมติทั้งหมด)
import test from "node:test";
import assert from "node:assert/strict";
import { buildReport, buildReportWithFull } from "../nyflow-insight/app/report.mjs";
import { flowCodes, nightCodes } from "../nyflow-insight/app/ward-months.mjs";
import { solveWards } from "../test/ward-chain.mjs";

const WARDS = [{ code: "02", label: "Ward1", beds: 40 }, { code: "03", label: "Ward2", beds: 40 }, { code: "01", label: "LR", beds: null }];
const MONTHS = ["2026-08-01", "2026-09-01", "2026-10-01", "2026-11-01", "2026-12-01"];
const small = v => v > 0 && v < 5;
function rng(a) { return n => { a = (a * 48271) % 2147483647; return a % n; }; }

/** ผู้ป่วยในของสี่เดือนติดกัน: n[รอยต่อ][หอ], a และ d [เดือน][หอ] */
function hospital(seed) {
  const R = rng(seed), size = [3, 8, 30][seed % 3], census = i => (seed % 2 ? (i < 2 ? 22 + R(16) : R(5)) : R(size)), turn = i => (seed % 2 ? (i < 2 ? 90 + R(120) : 8 + R(25)) : R(size));
  const n = MONTHS.map(() => WARDS.map((_, i) => census(i))), a = [], d = [];
  for (let m = 0; m < MONTHS.length - 1; m++) {
    const more = WARDS.map((_, i) => turn(i));
    a.push(more.map((x, i) => x + Math.max(0, n[m + 1][i] - n[m][i])));
    d.push(more.map((x, i) => x + Math.max(0, n[m][i] - n[m + 1][i])));
  }
  return { n, a, d };
}
const query = ({ n, a, d }, m) => async (sql, p) => {
  const rows = x => WARDS.flatMap((w, i) => (x[i] ? [{ w: w.code, n: x[i], old: 0 }] : []));
  if (/DATEDIFF/.test(sql)) return rows(n[MONTHS.indexOf(p[0])]);
  if (/FROM ipt/.test(sql)) return rows(/i\.rgtdate>=\?/.test(sql) ? a[m] : d[m]);
  return /HOUR|q4u_queue|optriage|oapp|ovstost/.test(sql) ? [] : [{ v: 0, r: 0, t: 0 }];
};
const month = (truth, m, monthly = true) => buildReport(query(truth, m), MONTHS[m], MONTHS[m + 1], WARDS, () => {}, null, monthly);
async function leaksOf(truth, monthly) {
  const wards = await Promise.all([0, 1, 2, 3].map(async m => (await month(truth, m, monthly)).ward));
  return solveWards({ beds: WARDS.map(w => Boolean(w.beds)), truth,
    seen: [[], ...wards.map(w => [{ n: w.rows.map(x => x[1]), used: w.used }])], move: wards.map(w => ({ a: w.rows.map(x => x[3]), d: w.rows.map(x => x[4]) })) });
}

test("เก็บรายงานสี่เดือนติดกันไว้ กลุ่ม 1-4 ของหอผู้ป่วยทุกกลุ่มยังมีมากกว่าหนึ่งคำตอบ", async () => {
  let count = 0, without = 0;
  for (let seed = 1; seed <= 400; seed++) {
    const truth = hospital(seed);
    count += [...truth.n.slice(1), ...truth.a, ...truth.d].flat().filter(small).length;
    assert.deepEqual(await leaksOf(truth, true), [], `seed ${seed}`);
    without += (await leaksOf(truth, false)).length;
  }
  assert.ok(count > 2000, `กลุ่มเล็กในชุดทดสอบมีแค่ ${count}`);
  assert.ok(without > 200, "ตัวตรวจต้องเจอช่องโหว่เมื่อแต่ละเดือนไม่รู้จักกัน");
});

test("ตัวอย่างที่เคยหลุด: สิ้นเดือนก่อนห้องคลอด 0 ราย เดือนนี้รับ 20 จำหน่าย 17 จึงรู้ว่าเหลือ 3 ทั้งที่ช่องนั้นซ่อน", async () => {
  const LR = [5, 0, 3, 0, 0], truth = { n: LR.map(v => [30, 28, v]), a: [[100, 100, 20], [100, 100, 20], [100, 100, 20], [100, 100, 20]], d: [[100, 100, 25], [100, 100, 17], [100, 100, 23], [100, 100, 20]] };
  const row = async (m, monthly) => (await month(truth, m, monthly)).ward.rows[2].filter((_, i) => i !== 2).slice(1);
  assert.deepEqual([await row(0, false), await row(1, false)], [[0, 20, 25], [-1, 20, 17]]); // แบบเดิม: 0 + 20 - 17 = 3
  assert.deepEqual([await row(0, true), await row(1, true)], [[0, 20, 25], [-1, 20, -2]]);
  assert.deepEqual((await month(truth, 1)).ward.rows.slice(0, 2), [["Ward1", 30, 40, 100, 100], ["Ward2", 28, 40, 100, 100]]); // หอที่ไม่มีกลุ่มเล็กแสดงครบ
});

test("ยอดของคืนเดียวกันตัดสินจากคืนนั้นอย่างเดียว และชุดอื่นที่เป็นไปได้ไม่ขัดกับเลขที่แสดง", async () => {
  const R = rng(9), fit = (code, v) => code === -2 || (code === -1 ? small(v) : code === v), by5 = v => (v < 5 ? 0 : 5 * Math.round(v / 5));
  let loose = 0;
  for (let t = 0; t < 500; t++) {
    const census = [R(45), R(9), R(5), R(20)], beds = [0, 1, 2], x = await nightCodes(census, beds), used = v => beds.reduce((s, i) => s + v[i], 0);
    assert.deepEqual(await nightCodes(census, beds), x);
    census.forEach((v, i) => { assert.ok(fit(x.n[i], v)); assert.ok(!small(x.n[i])); });
    for (const v of census.map((_, i) => i).filter(i => small(census[i]))) assert.ok(x.shifts.some(s => s[v]), "กลุ่มเล็กทุกกลุ่มต้องมีชุดอื่น");
    for (const s of x.shifts) {
      const other = census.map((v, i) => v + s[i]);
      other.forEach((v, i) => assert.ok(v >= 0 && fit(x.n[i], v)));
      assert.ok(fit(x.used, used(other)));
      if (![...census.keys()].every(i => by5(census[i]) === by5(other[i])) || by5(used(census)) !== by5(used(other))) loose++;
    }
  }
  assert.ok(loose <= 5, `ชุดอื่นที่ปัดทีละ 5 แล้วเลขเปลี่ยนต้องแทบไม่มี (${loose})`);
});

test("รับใหม่และจำหน่ายซ่อนเท่าที่จำเป็น", () => {
  assert.deepEqual(flowCodes(120, 118, [0, 0]), [120, 118]); // ต้นและสิ้นเดือนไม่มีกลุ่มเล็ก
  assert.deepEqual(flowCodes(20, 17, [1]), [20, -2]);
  assert.deepEqual(flowCodes(20, 0, [1]), [-2, 0]); // 0 เก็บไว้แสดงก่อน
  assert.deepEqual(flowCodes(3, 2, [0]), [-1, -1]); // ขยับพร้อมกันได้โดยยังเป็น 1-4 ทั้งคู่
  assert.deepEqual(flowCodes(3, 40, []), [-1, -2]);
  assert.deepEqual(flowCodes(0, 0, []), [0, 0]);
});

test("เลขเต็มเท่ากับข้อมูลจริงทุกช่อง ไม่ว่าจะซ่อนแบบรายเดือนหรือไม่", async () => {
  for (let seed = 1; seed <= 60; seed++) {
    const truth = hospital(seed), m = seed % 4, [on, off] = await Promise.all([true, false].map(x => buildReportWithFull(query(truth, m), MONTHS[m], MONTHS[m + 1], WARDS, () => {}, null, x)));
    assert.deepEqual(on.full, off.full);
    assert.deepEqual(on.full.ward.rows, WARDS.map((w, i) => [w.label, truth.n[m + 1][i], w.beds, truth.a[m][i], truth.d[m][i]]));
    assert.equal(on.full.ward.used, truth.n[m + 1][0] + truth.n[m + 1][1]);
    assert.deepEqual({ ...on.masked, ward: null }, { ...off.masked, ward: null }); // ส่วนอื่นของหน้าไม่ถูกแตะ
  }
});
