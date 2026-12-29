import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { createStore, scanPeriodView, thaiSec, parseThai } from "../nyflow-insight/app/scan.mjs";
import { createImports, readScans, ImportError } from "../nyflow-insight/app/import.mjs";

// ข้อมูลสมมติทั้งหมด
const dirs = []; test.after(() => dirs.forEach(d => fs.rmSync(d, { recursive: true, force: true })));
const MIN = 6e4, DAY = 864e5, NOW = parseThai("2026-12-29 12:00:00"), HEAD = "hn,dispensed_at,station,scan_id";
const day = back => thaiSec(NOW - back * DAY).slice(0, 10), at = (back, m) => parseThai(day(back) + " 09:00:00") + m * MIN;
let serial = 0;
const file = (rows, name = "scan-x.csv") => ({ name, text: "\uFEFF" + [HEAD, ...rows.map(([hn, t]) => `${hn},${thaiSec(t)},RX,s${++serial}`)].join("\r\n") + "\r\n" });
/** ผู้ป่วยสมมติ n คน ใบยาพิมพ์ก่อนสแกน 10, 11, 12, ... นาที ลงทะเบียนก่อนใบยา 60 นาที */
function sim({ latest = "2026-12-29 11:59:00", now = () => NOW } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "imp-")); dirs.push(dir);
  const db = new Map(), store = createStore({ dir, now }), calls = { n: 0 };
  const withDb = work => work(async (sql, v) => { calls.n++; if (/MAX\(pp/.test(sql)) return [{ t: latest }]; return (db.get(v[0]) ?? []).filter(r => r.vt >= v[1] && r.vt <= v[2]); });
  const visit = (hn, scan, wait, k = `${hn}-${scan}`) => db.set(String(hn), [...(db.get(String(hn)) ?? []), { v: k, vt: thaiSec(scan - (wait + 60) * MIN), k, t: thaiSec(scan - wait * MIN) }]);
  const people = (back, n, base) => Array.from({ length: n }, (_, i) => { const t = at(back, i * 2); visit(base + i, t, 10 + i); return [base + i, t]; });
  const imports = createImports({ dir, store, withDb, now });
  return { dir, db, store, withDb, visit, people, imports, calls, read: f => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) };
}
const code = status => e => e instanceof ImportError && e.status === status;

test("อ่านได้ 2 แบบ: ไฟล์รายวันและ view-all แถวเสียข้าม รายการซ้ำนับครั้งเดียว", () => {
  const a = { name: "a", text: `\uFEFF${HEAD}\r\n004321,2026-12-01 09:00:00,RX,q1\r\n00000,2026-12-01 09:00:00,RX,q2\r\n1234567,2026-12-01 09:00:00,RX,q3\r\n77,1/12/2026 9:00,RX,q4\r\n` };
  const v = { name: "view-all.csv", text: 'HN,date,time,station\n="000088",2026-12-01,08:00:00,RX\n' }, r = readScans([a, a, v]);
  assert.deepEqual(r.scans.map(x => x.hn), ["88", "4321"]); assert.equal(r.broken, 6);
  for (const bad of [null, [], [{}], [{ name: "x", text: "a,b\n1,2" }], [{ name: "x", text: HEAD + "\n" }]]) assert.throws(() => readScans(bad), code(400));
});

test("ตรวจไม่เขียนอะไร บันทึกแล้วขึ้นหน้าเลือกวันที่ ไม่มี HN ในไฟล์ ประวัติ หรือคำตอบ", async () => {
  const s = sim(), rows = s.people(5, 21, 700100), before = fs.readdirSync(s.dir).map(f => [f, fs.readFileSync(path.join(s.dir, f), "utf8")]);
  const p = await s.imports.preview("it", [file(rows)]);
  assert.deepEqual(p.rows, [{ day: day(5), n: 21, med: 20, p80: 26, left: 0, low: false }]);
  assert.deepEqual(fs.readdirSync(s.dir).map(f => [f, fs.readFileSync(path.join(s.dir, f), "utf8")]), before);
  assert.deepEqual(s.imports.save("it", p.id), { saved: 1 });
  const view = scanPeriodView("ok", ["pharmacy"], s.store.report(), { from: day(5), until: day(5), unsure: s.store.unsure(), total: s.store.total() });
  assert.equal(view.days[0].pharmacy.med, 20); assert.equal(view.receive.today.n, 21); assert.equal(view.receive.today.med, 80);
  const all = fs.readdirSync(s.dir).map(f => fs.readFileSync(path.join(s.dir, f), "utf8")).join() + JSON.stringify([p, s.imports.view()]);
  assert.ok(!rows.some(([hn]) => all.includes(String(hn)))); assert.equal(s.imports.view()[0].who, "it");
  assert.equal(createStore({ dir: s.dir, now: () => NOW }).report().days[day(5)].pharmacy.n, 21, "เริ่มระบบใหม่แล้วยังอยู่");
  assert.throws(() => s.imports.save("it", p.id), code(409), "กดบันทึกซ้ำไม่ได้");
});

test("ผลจับคู่ตรงกับกติกาการสแกนสด: ซ้ำใน 10 นาที, ใบเดิม, หาไม่พบ, หลาย visit และซ่อน 1-4", async () => {
  const s = sim(), rows = s.people(6, 12, 500100), t = at(6, 200);
  rows.push([500100, at(6, 5)], [500101, at(6, 40)], [999001, t], [999002, t]);
  s.visit(888, t, 30, "a"); s.db.get("888").push({ v: "b", vt: thaiSec(t - 20 * MIN), k: "b", t: thaiSec(t - 5 * MIN) }); rows.push([888, t]);
  const p = await s.imports.preview("it", [file(rows), file([[500200, at(7, 0)]])]);
  assert.deepEqual(p.rows.map(r => [r.day, r.n, r.left]), [[day(7), 0, -1], [day(6), 12, -1]]);
  s.imports.save("it", p.id); const x = s.read("scan-report.json").days[day(6)].pharmacy;
  assert.deepEqual([x.n, x.miss, x.dup, x.bad, s.store.unsure()[day(6)].pharmacy], [12, -1, -1, 0, -1]);
});

test("วันที่ระบบสดยังแก้ได้ วันที่มียอดแล้ว และวันเก่าเกิน ถูกข้าม ไม่ทับของเดิม", async () => {
  const s = sim(), mix = [0, 1, 2, 3, 366, 367].flatMap((b, i) => s.people(b, 6, 300100 + i * 100));
  const p = await s.imports.preview("it", [file(mix)]);
  assert.deepEqual(p.rows.map(r => r.day), [day(366), day(3)]);
  assert.deepEqual(p.skipped, [{ day: day(367), why: "old" }, { day: day(2), why: "new" }, { day: day(1), why: "new" }, { day: day(0), why: "new" }]);
  s.imports.save("it", p.id); const kept = JSON.stringify(s.store.report().days);
  const again = await s.imports.preview("it", [file(mix)]);
  assert.equal(again.id, null); assert.equal(again.skipped.filter(x => x.why === "have").length, 2); assert.equal(JSON.stringify(s.store.report().days), kept);
});

test("ยกเลิก: หายเฉพาะชุดนั้น ยอด ER วันเดียวกันยังอยู่ และนำเข้าใหม่ได้", async () => {
  const s = sim(), er = { n: 9, med: 5, p25: 4, p75: 6, p80: 7, miss: 0, bad: 0, dup: 0 };
  s.store.addDays("er", { [day(5)]: { sum: er, unsure: 0, total: [] } });
  const a = [file(s.people(5, 8, 1000))], b = [file(s.people(9, 8, 2000))];
  const pa = await s.imports.preview("it", a); s.imports.save("it", pa.id);
  const pb = await s.imports.preview("it2", b); s.imports.save("it2", pb.id);
  assert.deepEqual(s.imports.undo("it2", pa.id), { removed: 1 });
  const d = s.store.report().days; assert.deepEqual(d[day(5)], { er }); assert.equal(d[day(9)].pharmacy.n, 8); assert.equal(s.store.total()[day(5)], undefined);
  assert.equal(s.imports.view()[1].undone.who, "it2"); assert.throws(() => s.imports.undo("it", pa.id), code(409)); assert.equal(s.imports.any(), true);
  const re = await s.imports.preview("it", a); s.imports.save("it", re.id); assert.equal(s.store.report().days[day(5)].pharmacy.n, 8);
});

test("กล่องสแกนสดระหว่างตรวจไฟล์: ไม่หายและไม่ปนกัน ตรวจพร้อมกันสองคนไม่ได้", async () => {
  const s = sim(), rows = s.people(5, 8, 1000), job = s.imports.preview("it", [file(rows)]);
  await assert.rejects(s.imports.preview("it2", [file(rows)]), code(409));
  assert.equal(s.store.record("pharmacy", { code_type: "hn", code_value: "4444", dispensed_at: thaiSec(NOW) }).http, 201);
  const p = await job; assert.throws(() => s.imports.save("it2", p.id), code(409), "คนอื่นกดบันทึกแทนไม่ได้"); s.imports.save("it", p.id);
  s.store.settle([{ id: s.store.pending()[0].id, wait: 7, total: 70 }]);
  assert.equal(s.store.report().days[day(0)].pharmacy.n, -1); assert.equal(s.store.report().days[day(5)].pharmacy.n, 8);
});

test("ฐานสำรองตามไม่ทัน ฐานหลุด หรือดิสก์เขียนไม่ได้: ไม่มียอดค้าง และลองใหม่ได้", async () => {
  const late = sim({ latest: null }); await assert.rejects(late.imports.preview("it", [file(late.people(5, 8, 1000))]), code(503));
  const s = sim(), f = [file(s.people(5, 8, 1000))], down = createImports({ dir: s.dir, store: s.store, now: () => NOW, withDb: async () => { throw Object.assign(Error(), { code: "ECONNREFUSED" }); } });
  await assert.rejects(down.preview("it", f), { code: "ECONNREFUSED" }); await assert.rejects(down.preview("it", f), { code: "ECONNREFUSED" }, "ไม่ค้างสถานะกำลังตรวจ");
  for (const name of ["scan-imports.json", "scan-queue.json", "scan-report.json"]) {
    const p = await s.imports.preview("it", f), block = path.join(s.dir, name + ".tmp"); fs.mkdirSync(block);
    assert.throws(() => s.imports.save("it", p.id)); fs.rmdirSync(block);
    assert.equal(s.store.report().days[day(5)], undefined, name);
    const id = s.imports.view()[0]?.id; if (id) s.imports.undo("it", id); // ประวัติที่ค้างอยู่กดยกเลิกได้
  }
  const p = await s.imports.preview("it", f); s.imports.save("it", p.id); assert.equal(s.store.report().days[day(5)].pharmacy.n, 8);
});

test("ผลที่ตรวจไว้หมดอายุใน 15 นาที และจับคู่ได้น้อยต้องเตือน", async () => {
  let t = NOW; const s = sim({ now: () => t }), rows = s.people(5, 5, 1000); for (let i = 0; i < 8; i++) rows.push([600000 + i, at(5, 60 + i)]);
  const p = await s.imports.preview("it", [file(rows)]); assert.deepEqual([p.rows[0].low, p.rows[0].left], [true, 8]);
  t += 15 * MIN + 1; assert.throws(() => s.imports.save("it", p.id), code(409));
});
