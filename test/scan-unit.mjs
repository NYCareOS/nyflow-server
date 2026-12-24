// ข้อมูลสมมติทั้งหมด: node scan-unit.mjs
import assert from "node:assert/strict";
import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import http from "node:http";
import { createStore, createScanServer, summarize, scanView, scanWeekOf, assertScanReport, parseThai, thaiSec } from "../nyflow-insight/app/scan.mjs";
import { matchOnce } from "../nyflow-insight/app/match.mjs";
const MIN = 6e4, tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "nyscan")), T0 = parseThai("2026-12-20 10:00:00");
let n = 0; const ok = async (name, f) => { await f(); n++; console.log("ok  " + name); };
const body = (hn, id, extra) => ({ code_type: "hn", code_value: hn, station: "OPD-RX-1", client_scan_id: id, ...extra });
const st = r => r.payload.status, raw = d => fs.readdirSync(d).map(f => fs.readFileSync(path.join(d, f), "utf8")).join("\n");
// ฐานจำลอง: visit/ใบยา ที่ "มาถึงฐานสำรอง" แล้ว; แถวที่ไม่ใส่ rx ของ HN 1 คือคนอื่นที่ลงทะเบียนและได้ใบยาเวลาเดียวกัน
const fakeDb = v => async work => work(async (sql, a) => {
  if (sql.includes("MAX(")) {
    const w = v.filter(r => r.reg >= a[0] && r.reg <= a[1]), all = sql.includes("prscpoint") ? w.flatMap(r => r.rx ? r.rx.map(x => x[1]) : r.hn === "1" ? [r.reg] : []) : w.map(r => r.reg);
    return [{ t: all.filter(x => x >= a[2] && x <= a[3]).sort().at(-1) ?? null }];
  }
  const mine = v.filter(r => Number(r.hn) === Number(a[0]) && // ovst.hn เป็น int(8)
    r.reg >= a[1] && r.reg <= a[2]);
  return (sql.includes("prsc p") ? mine.flatMap(r => (r.rx?.length ? r.rx : [[null, null]]).map(([k, t]) => ({ v: r.vn, vt: r.reg, k, t }))) : mine.filter(r => r.er).map(r => ({ v: r.vn, vt: r.reg, k: r.vn, t: r.reg }))).sort((x, y) => y.t < x.t ? -1 : 1);
});
const at = m => thaiSec(T0 + m * MIN);

await ok("HN 1-6 หลัก ตัดศูนย์นำหน้า (0012 = 12); ศูนย์ล้วนและค่าอื่นไม่รับ", () => {
  const d = tmp(), s = createStore({ dir: d, now: () => T0 });
  for (const [i, h] of ["1", "0012", "12345", "000123", "100"].entries()) assert.equal(st(s.record("pharmacy", body(h, "a" + i))), "saved", h);
  assert.deepEqual(s.pending().map(x => x.hn), ["1", "12", "12345", "123", "100"]);
  for (const h of ["12", "012", "000012"]) { assert.equal(st(s.record("pharmacy", body(h, "r" + h))), "already_dispensed", h); }
  assert.equal(st(s.record("er", body("012", "e"))), "saved", "แยกห้อง"); s.settle([{ id: s.pending().at(-1).id, miss: true }]);
  for (const h of ["", "0", "000000", "1234567", "12a", " 12", "12\n", "๑๒", "-1", 12, null, ["1"], undefined]) assert.equal(s.record("pharmacy", body(h, "z")).http, 400);
  for (const b of [null, [], "x", { code_value: "1" }, { code_type: "prscno", code_value: "1" }]) assert.equal(s.record("pharmacy", b).http, 400);
  assert.equal(s.pending().length, 5);
  // คิวค้างจากรุ่นก่อนที่ยังมีศูนย์นำหน้า: อ่านแล้วปรับและยังกันซ้ำ
  const o = tmp(); fs.writeFileSync(path.join(o, "scan-queue.json"), JSON.stringify({ pending: [{ id: "x", room: "er", hn: "0045", at: T0 }], ids: [], days: {} }));
  const z = createStore({ dir: o, now: () => T0 }); assert.equal(z.pending()[0].hn, "45"); assert.equal(st(z.record("er", body("45", "q"))), "already_dispensed");
});
await ok("ข้อมูลการ์ดสแกน: สัปดาห์ที่เก็บไว้กับวันนี้ เฉพาะ 6 ช่อง ซ่อน 1-4 ซ้ำอีกชั้น ไม่มียอดรวมให้ลบย้อน", () => {
  const good = { n: 9, med: 12, p25: 8, p75: 20, p80: 22, miss: 7, bad: 6, dup: 5 }, report = { updatedAt: "2026-12-20 10:00", days: { "2026-12-20": { pharmacy: good, er: { ...good, n: 3 } }, "2026-12-07": { er: { ...good, n: 0 } }, "2026-12-06": { er: good } } }, unsure = { "2026-12-20": { pharmacy: 0, er: 2 } };
  const v = scanView("ok", ["pharmacy", "er"], report, "2026-12-20", { unsure, week: scanWeekOf({ from: "2026-12-07", until: "2026-12-13" }, report, unsure) }), last = v.days.at(-1), hid = { med: null, p25: null, p75: null, p80: null };
  assert.deepEqual(v.days.map(x => x.day), ["07", "08", "09", "10", "11", "12", "13", "20"].map(x => "2026-12-" + x)); assert.deepEqual(v.week, { from: "2026-12-07", until: "2026-12-13" });
  assert.deepEqual(last, { day: "2026-12-20", pharmacy: { n: 9, med: 12, p25: 8, p75: 20, p80: 22, left: 13 }, er: { n: -1, ...hid, left: -1 } });
  assert.deepEqual(v.days[0], { day: "2026-12-07", pharmacy: null, er: { n: 0, ...hid, left: null } }, "วันที่ใช้วิธีเดิมต้องบอกว่าไม่รู้ ไม่ใช่ 0"); assert.ok(!/miss|bad|dup|12-06/.test(JSON.stringify(v)));
  for (let n = -1; n < 12; n++) { const x = scanView("ok", ["er"], { updatedAt: "", days: { "2026-01-01": { er: { ...good, n } } } }, "2026-01-01").days.at(-1).er; assert.equal(x.n, n > 0 && n < 5 ? -1 : n); assert.equal(x.med, n < 5 ? null : 12); }
  assert.deepEqual(scanView("off", [], null, "2026-12-20"), { state: "off", updatedAt: null, rooms: [], week: null, receive: null, days: [] });
});
await ok("กันซ้ำ 10 นาทีแยกห้อง รวมรายการที่กล่องส่งย้อนหลัง และหลังลบ HN แล้ว", async () => {
  let t = T0; const d = tmp(), s = createStore({ dir: d, now: () => t });
  assert.equal(st(s.record("pharmacy", body("55123", "a"))), "saved");
  assert.deepEqual([s.record("pharmacy", body("55123", "a")).retry, s.record("pharmacy", body("55123", "a")).payload.saved], [true, 0]);
  assert.equal(st(s.record("er", body("55123", "a"))), "saved");
  await matchOnce({ store: s, now: () => t, withDb: fakeDb([{ hn: "55123", vn: 1, er: 1, reg: at(-30), rx: [[9, at(-20)]] }, { hn: "1", reg: at(0) }]) });
  assert.equal(s.pending().length, 2, "ฐานยังไม่ตามทัน ต้องรอ");
  t = T0 + 6 * MIN;
  await matchOnce({ store: s, now: () => t, withDb: fakeDb([{ hn: "55123", vn: 1, er: 1, reg: at(-30), rx: [[9, at(-20)]] }, { hn: "1", reg: at(1) }]) });
  assert.equal(s.pending().length, 0); assert.ok(!raw(d).includes("55123"));
  t = T0 + 10 * MIN - 1000; assert.equal(st(s.record("pharmacy", body("55123", "b"))), "already_dispensed");
  t = T0 + 10 * MIN; assert.equal(st(s.record("pharmacy", body("55123", "c"))), "saved");
  t = T0 + 90 * MIN; assert.equal(st(s.record("pharmacy", body("55123", "d", { dispensed_at: at(5) }))), "already_dispensed");
});
await ok("รอจับคู่ → นาทีที่รอถูกต้อง ไม่หยิบใบยาเก่าตอนฐานหน่วง แล้วลบ HN/VN/เลขใบยา", async () => {
  let t = T0; const d = tmp(), s = createStore({ dir: d, now: () => t }), db = [];
  for (let i = 0; i < 6; i++) { const hn = "77700" + i; s.record("pharmacy", body(hn, "p" + i)); s.record("er", body(hn, "e" + i)); db.push({ hn, vn: 8800000 + i, er: 1, reg: at(-60 - i), rx: [[9900000 + i, at(-50)]] }); }
  assert.ok(raw(d).includes("777003"));
  assert.equal(await matchOnce({ store: s, now: () => t, withDb: fakeDb(db) }), 0, "เห็นแค่ใบเก่า ต้องยังไม่จับคู่");
  db.forEach((r, i) => r.rx.push([9950000 + i, at(-10 - i * 2)])); db.push({ hn: "1", vn: 3, reg: at(4) }); t = T0 + 5 * MIN;
  assert.equal(await matchOnce({ store: s, now: () => t, withDb: fakeDb(db) }), 12);
  const r = s.report().days["2026-12-20"];
  assert.deepEqual(r.pharmacy, { n: 6, med: 15, p25: 13, p75: 18, p80: 18, miss: 0, bad: 0, dup: 0 });
  assert.equal(r.er.n, 6); assert.equal(r.er.med, 63);
  assert.ok(!/77700\d|88000\d\d|99[05]000\d/.test(raw(d)), "ไม่มี HN/VN/ใบยาในไฟล์ใดเลย"); assert.deepEqual(fs.readdirSync(d).sort(), ["scan-queue.json", "scan-report.json"]);
  t = T0 + 20 * MIN; s.record("pharmacy", body("777000", "again")); db.push({ hn: "1", vn: 4, reg: at(21) }); t = T0 + 22 * MIN; await matchOnce({ store: s, now: () => t, withDb: fakeDb(db) });
  assert.deepEqual([s.report().days["2026-12-20"].pharmacy.n, s.report().days["2026-12-20"].pharmacy.dup], [6, -1], "ใบยาเดิมไม่นับเวลาซ้ำ");
});
await ok("ไม่พบใบยา / เวลาติดลบ / หมดอายุ: ลบ HN และไม่ปนเวลารอ", async () => {
  let t = T0; const d = tmp(), s = createStore({ dir: d, now: () => t, pendingHours: 24 });
  for (const i of [1, 2, 3, 4, 5]) s.record("pharmacy", body("66600" + i, "x" + i));
  s.record("pharmacy", body("666009", "neg"));
  const db = [{ hn: "666009", vn: 1, reg: at(-5), rx: [[5, at(1)]] }, { hn: "1", reg: at(3) }]; t = T0 + 30 * MIN;
  await matchOnce({ store: s, now: () => t, withDb: fakeDb(db) }); assert.equal(s.pending().length, 5);
  t = T0 + 61 * MIN; await matchOnce({ store: s, now: () => t, withDb: fakeDb(db) }); assert.equal(s.pending().length, 0);
  assert.deepEqual(s.report().days["2026-12-20"].pharmacy, { n: 0, med: null, p25: null, p75: null, p80: null, miss: 5, bad: -1, dup: 0 });
  s.record("pharmacy", body("666100", "late")); t += 24 * 60 * MIN;
  await matchOnce({ store: s, now: () => t, withDb: async () => { throw Object.assign(new Error("x"), { code: "ECONNREFUSED" }); } }).catch(() => s.settle([]));
  assert.equal(s.pending().length, 0); assert.ok(!/666\d\d\d/.test(raw(d))); assert.equal(s.report().days["2026-12-20"].pharmacy.miss, 6);
  s.record("pharmacy", body("666200", "old", { dispensed_at: at(0) })); assert.equal(s.pending().length, 0, "สแกนเก่าเกินกำหนดไม่เก็บ HN");
});
await ok("ฐานหลุดกลางรอบ: เก็บผลที่ได้แล้ว ที่เหลือรอ; เปิดใหม่ไม่หายและยังกันซ้ำ", async () => {
  let t = T0; const d = tmp(); let s = createStore({ dir: d, now: () => t });
  for (const i of [1, 2]) { t = T0 + i * 1000; s.record("er", body("44400" + i, "k" + i)); }
  t = T0 + 5 * MIN; const q = fakeDb([1, 2].map(i => ({ hn: "44400" + i, vn: i, er: 1, reg: at(-9) })).concat({ hn: "1", reg: at(2) }));
  await assert.rejects(matchOnce({ store: s, now: () => t, withDb: work => q(f => work((sql, a) => { if (a[0] === "444002") throw Object.assign(new Error("x"), { code: "ECONNRESET" }); return f(sql, a); })) }));
  assert.deepEqual(s.pending().map(x => x.hn), ["444002"]);
  s = createStore({ dir: d, now: () => t });
  assert.deepEqual(s.pending().map(x => x.hn), ["444002"]); assert.equal(st(s.record("er", body("444002", "k9"))), "already_dispensed"); assert.equal(s.record("er", body("444001", "k1")).retry, true);
  await matchOnce({ store: s, now: () => t, withDb: q }); assert.equal(s.report().days["2026-12-20"].er.n, -1);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(d, "scan-queue.json"))).days["2026-12-20"].er.w, [9, 9]);
  fs.writeFileSync(path.join(d, "scan-queue.json"), "{เสีย"); assert.throws(() => createStore({ dir: d }), "ไฟล์เสียต้องไม่ถูกเขียนทับ");
});
// ชุดคำตอบที่รู้ล่วงหน้า (golden): visit = [เลข visit, นาทีที่ลงทะเบียน, [[เลขใบยา, นาทีที่พิมพ์]...]] สแกนที่นาที 0
const golden = async (room, visits, { before = [], T = T0, db: extra = [] } = {}) => {
  let t = T; const d = tmp(), s = createStore({ dir: d, now: () => t }), a = m => thaiSec(T + m * MIN);
  const db = visits.map(([vn, reg, rx]) => ({ hn: "555123", vn, er: 1, reg: a(reg), rx: (rx || []).map(([k, m]) => [k, a(m)]) })).concat({ hn: "1", vn: 999, reg: a(2) }, extra);
  s.record(room, body("555123", "g")); const id = s.pending()[0].id;
  if (before.length) s.settle([{ id: "x", miss: true, keys: before.map(k => [room, k]) }]);
  t = T + 5 * MIN; await matchOnce({ store: s, now: () => t, withDb: fakeDb(db) });
  if (s.pending().some(x => x.id === id)) return "รอ";
  const day = thaiSec(T).slice(0, 10), q = JSON.parse(fs.readFileSync(path.join(d, "scan-queue.json"))), x = q.days[day][room];
  return q.unsure[day][room] ? "พักไว้" : x.dup ? "ซ้ำ" : x.bad ? "เวลาผิด" : x.w[0];
};
await ok("ห้องยา: HN เดียวหลาย visit หลายใบยา ไม่เดา visit และไม่หยิบ visit เก่าเงียบๆ", async () => {
  const g = (v, o) => golden("pharmacy", v, o);
  assert.equal(await g([[1, -90, [[11, -40], [12, -15]]]]), 15, "visit เดียวหลายใบ ใช้ใบล่าสุด");
  assert.equal(await g([[1, -300, [[11, -250]]], [2, -60, [[21, -10]]]]), "พักไว้", "สอง visit มีใบยาที่ยังไม่นับทั้งคู่");
  assert.equal(await g([[1, -300, [[11, -250]]], [2, -60, [[21, -10]]]], { before: [11] }), 10, "visit เก่านับไปแล้ว เหลือ visit เดียว");
  assert.equal(await g([[1, -300, [[11, -250]]], [2, -20]]), "พักไว้", "มาครั้งใหม่ยังไม่มีใบยา ห้ามใช้ใบเก่า");
  assert.equal(await g([[1, -300, [[11, -250]]], [2, -20, [[21, 30]]]]), "พักไว้", "ใบใหม่พิมพ์หลังสแกน ห้ามใช้ใบเก่า");
  assert.equal(await g([[1, -300], [2, -60, [[21, -10]]]]), 10, "visit เก่าไม่มีใบยา ไม่ทำให้กำกวม");
  assert.equal(await g([[1, -90, [[11, -40]]]], { before: [11] }), "ซ้ำ");
  assert.equal(await g([[1, -13 * 60, [[11, -12 * 60 - 30]]]], { T: parseThai("2026-12-20 22:00:00") }), "รอ", "ลงทะเบียนเกิน 12 ชม. แม้วันเดียวกัน ไม่ใช้");
  assert.equal(await g([[1, -100, [[11, -45]]]], { T: parseThai("2026-12-20 00:20:00") }), 45, "ข้ามเที่ยงคืน");
  assert.equal(await g([[1, -90, [[0, -40]]]]), "รอ", "เลขใบยา 0 ไม่ใช่ใบยา");
  const v = [[1, -300, [[11, -250]]], [2, -60, [[21, -10]]], [3, -30, [[31, -5]]]]; for (const p of [[0, 1, 2], [2, 1, 0], [1, 2, 0]]) assert.equal(await g(p.map(i => v[i])), "พักไว้", "ลำดับแถวไม่เปลี่ยนผล");
});
await ok("ER: หลาย visit พักไว้, visit ที่นับแล้วไม่ใช้ซ้ำ, ข้ามเที่ยงคืน", async () => {
  const g = (v, o) => golden("er", v, o);
  assert.equal(await g([[1, -40]]), 40); assert.equal(await g([[1, -300], [2, -40]]), "พักไว้"); assert.equal(await g([[1, -300], [2, -40]], { before: [1] }), 40);
  assert.equal(await g([[1, -40]], { before: [1] }), "ซ้ำ"); assert.equal(await g([[1, -50]], { T: parseThai("2026-12-20 00:10:00") }), 50);
});
await ok("ห้องยารอใบยาที่ใหม่กว่าสแกน ไม่ใช่แค่มีคนลงทะเบียนใหม่", async () => {
  let t = T0; const s = createStore({ dir: tmp(), now: () => t }), db = [{ hn: "555123", vn: 1, er: 1, reg: at(-60), rx: [[11, at(-50)]] }, { hn: "2", vn: 2, reg: at(3) }];
  s.record("pharmacy", body("555123", "a")); s.record("er", body("555123", "b")); t = T0 + 5 * MIN;
  await matchOnce({ store: s, now: () => t, withDb: fakeDb(db) }); assert.deepEqual(s.pending().map(x => x.room), ["pharmacy"], "ER ตามทันแล้ว แต่ใบยายังไม่ถึง");
  db[0].rx.push([12, at(-8)]); db.push({ hn: "3", vn: 3, reg: at(-20), rx: [[13, at(4)]] });
  await matchOnce({ store: s, now: () => t, withDb: fakeDb(db) }); assert.equal(s.pending().length, 0);
});
await ok("ความครอบคลุม: รายงานเดิมคงรูปแบบ, วันที่คาบเกี่ยววิธีเดิมบอกว่าไม่รู้, ปิดยอดแล้วไม่เก็บเลขน้อย", async () => {
  let t = T0; const d = tmp(), s = createStore({ dir: d, now: () => t }), db = [{ hn: "1", vn: 999, reg: at(2) }];
  for (let i = 0; i < 9; i++) { const hn = "55510" + i; s.record("er", body(hn, "c" + i)); db.push({ hn, vn: 10 + i, er: 1, reg: at(-20) }); if (i > 5) db.push({ hn, vn: 50 + i, er: 1, reg: at(-200) }); }
  t += 5 * MIN; await matchOnce({ store: s, now: () => t, withDb: fakeDb(db) });
  assert.deepEqual(s.report().days["2026-12-20"].er, { n: 6, med: 20, p25: 20, p75: 20, p80: 20, miss: 0, bad: 0, dup: 0 }); assert.deepEqual(s.unsure(), { "2026-12-20": { er: 3 } });
  assert.equal(scanView("ok", ["er"], s.report(), "2026-12-20", { unsure: s.unsure() }).days.at(-1).er.left, -1, "1-4 ไม่ส่งเลขจริง");
  for (let k = 0; k < 4; k++) { t += 24 * 60 * MIN; s.settle([]); } assert.deepEqual(s.unsure(), { "2026-12-20": { er: -1 } });
  const o = tmp(); t = T0; fs.writeFileSync(path.join(o, "scan-queue.json"), JSON.stringify({ pending: [{ id: "x", room: "er", hn: "45", at: T0 }], ids: [], days: { "2026-12-20": { er: { w: [5], miss: 0, bad: 0, dup: 0 } } } }));
  const z = createStore({ dir: o, now: () => t }); z.settle([{ id: "x", amb: true }]); assert.deepEqual(z.unsure(), { "2026-12-20": { er: -1 } });
});
await ok("ปิดยอดรายวัน: ลบนาทีรายครั้ง แต่ยอดรวมยังอยู่", async () => {
  let t = T0; const d = tmp(), s = createStore({ dir: d, now: () => t }), db = [{ hn: "1", reg: at(2) }];
  for (let i = 0; i < 5; i++) { s.record("er", body("33300" + i, "q" + i)); db.push({ hn: "33300" + i, vn: i + 1, er: 1, reg: at(-i - 1) }); }
  t += 3 * MIN; await matchOnce({ store: s, now: () => t, withDb: fakeDb(db) }); const before = structuredClone(s.report().days["2026-12-20"]);
  for (let k = 0; k < 4; k++) { t += 24 * 60 * MIN; s.settle([]); }
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(d, "scan-queue.json"))), { pending: [], ids: [], days: {}, unsure: { "2026-12-20": { er: 0 } } }); assert.deepEqual(s.report().days["2026-12-20"], before); assert.equal(before.er.med, 3);
});
await ok("สถิติ Median/P25/P75/P80 เทียบวิธีอิสระ 2000 รอบ และซ่อน n<5 ทุกกรณี", () => {
  let seed = 7; const rnd = m => (seed = seed * 48271 % 2147483647) % m;
  const ref = (a, p) => { const b = [...a].sort((x, y) => x - y), h = p * (b.length - 1), lo = b[Math.floor(h)], hi = b[Math.ceil(h)]; return Math.round(lo * (1 - (h % 1)) + hi * (h % 1)); };
  for (let i = 0; i < 2000; i++) {
    const w = Array.from({ length: rnd(40) }, () => rnd(300)), miss = rnd(8), bad = rnd(8), r = summarize({ w, miss, bad, dup: 0 });
    if (w.length < 5) assert.deepEqual([r.n, r.med, r.p25, r.p75, r.p80], [w.length ? -1 : 0, null, null, null, null]);
    else for (const [k, p] of [["med", .5], ["p25", .25], ["p75", .75], ["p80", .8]]) assert.ok(Math.abs(r[k] - ref(w, p)) <= 1 && r.n === w.length, k);
    assert.equal(r.miss, miss && miss < 5 ? -1 : miss); assertScanReport({ updatedAt: "2026-12-20 10:00", days: { "2026-12-20": { er: r } } });
  }
  const good = summarize({ w: [1, 2, 3, 4, 5], miss: 0, bad: 0, dup: 0 }), wrap = x => ({ updatedAt: "2026-12-20 10:00", days: { "2026-12-20": { er: x } } });
  for (const x of [{ ...good, hn: "123456" }, { ...good, n: 3 }, { ...good, med: "55123" }, { ...good, miss: 2 }]) assert.throws(() => assertScanReport(wrap(x)));
});
await ok("HTTP: ตรงสัญญากล่อง คีย์ IP ห้อง ป้าย และ 503 เมื่อบันทึกไม่ได้", async () => {
  const key = "test-scanner-key-rx-01", key2 = "test-scanner-key-er-02", d = tmp(), logs = []; let t = T0;
  const store = createStore({ dir: d, now: () => t }), rooms = { pharmacy: { key, ips: ["127.0.0.1"], screens: ["127.0.0.1"] }, er: { key: key2, ips: ["::1"], screens: ["127.0.0.1"] } };
  const srv = createScanServer({ rooms, store, log: (...a) => logs.push(a), now: () => t }); await new Promise(r => srv.listen(0, "::", r)); const { port } = srv.address();
  const call = (method, p, { host = "127.0.0.1", k, data } = {}) => new Promise((ok, no) => { const r = http.request({ host, port, path: p, method, headers: k ? { "X-Scanner-Key": k } : {} }, x => { let b = ""; x.on("data", c => b += c).on("end", () => ok({ code: x.statusCode, b, j: JSON.parse(b) })); }).on("error", no); r.end(data); });
  const scan = (hn, id, o = {}) => call("POST", "/api/dispense", { k: key, data: JSON.stringify(body(hn, id)), ...o });
  assert.deepEqual((await call("GET", "/health")).j, { mode: "scan_only", status: "ok" });
  const chk = async o => { const r = await call("POST", "/api/scanner/check", o); return [r.code, r.b]; };
  assert.deepEqual(await chk({ k: key }), [200, '{"check":"rx1","result":"ready"}']); assert.deepEqual(await chk({ k: key2 }), [401, '{"check":"rx1","result":"key_rejected"}']); assert.deepEqual(await chk({}), [401, '{"check":"rx1","result":"key_rejected"}']);
  assert.equal((await scan("55123", "a")).code, 201); assert.equal((await scan("55123", "a")).code, 200); assert.equal((await scan("55123", "b")).j.status, "already_dispensed"); assert.equal((await scan("1234567", "c")).code, 400);
  assert.equal((await scan("55123", "a", { host: "::1", k: key2 })).code, 201); assert.deepEqual(store.pending().map(x => x.room), ["pharmacy", "er"], "กล่อง ER ที่ส่ง OPD-RX-1 ต้องลงห้อง ER");
  for (let i = 0; i < 3; i++) assert.equal((await scan("55999", "w", { k: key2 })).code, 401);
  assert.equal((await call("POST", "/api/dispense", { k: key, data: "{" })).code, 400); assert.equal((await call("GET", "/api/dispense")).code, 404); assert.equal((await call("GET", "/")).code, 404);
  const big = await scan("1", "x", { data: "x".repeat(20000) }).catch(() => ({ code: 503 })); assert.equal(big.code, 503);
  t += 2 * MIN; fs.mkdirSync(path.join(d, "scan-queue.json.tmp")); assert.equal((await scan("55888", "n")).code, 503); assert.equal(store.pending().length, 2); fs.rmdirSync(path.join(d, "scan-queue.json.tmp")); assert.equal((await scan("55888", "n")).code, 201);
  const f = (await call("GET", "/api/notify?since=0")).j, e = (await call("GET", "/api/notify?room=er&since=0")).j;
  assert.deepEqual(f.events.map(x => x.sound), ["saved", "already_dispensed", "invalid_hn", "key_rejected", "invalid_hn", "error", "error", "saved"], "error ห่างกันเกิน 1 นาทีจึงแจ้ง 2 ครั้ง");
  assert.deepEqual(e.events, [{ id: 1, color: "green", sound: "er_saved" }]); assert.ok(f.events.every(x => Object.keys(x).join() === "id,color,sound")); assert.equal((await call("GET", `/api/notify?since=${f.last_id}`)).j.events.length, 0);
  assert.equal((await call("GET", "/api/notify", { host: "::1" })).code, 403, "กล่องที่ไม่ใช่จอดึงป้ายไม่ได้");
  assert.ok(!/55123|55888|55999/.test(JSON.stringify([f, e, logs])));
  rooms.pharmacy.key = ""; assert.deepEqual(await chk({ k: key }), [503, '{"check":"rx1","result":"key_missing"}']); assert.equal((await scan("5", "m")).code, 503); rooms.pharmacy.key = key;
  // IP ของกล่องเปลี่ยน: ต้องได้ 401 (กล่องเก็บไว้) ไม่ใช่ 403 (กล่องทิ้ง) ไม่บันทึก เตือนจอของห้อง และ log ไม่มีเลขหรือรหัส
  rooms.pharmacy.ips = []; t += 2 * MIN; logs.length = 0; const n0 = store.pending().length, last = (await call("GET", "/api/notify?room=pharmacy")).j.last_id;
  const right = await scan("5", "m"), wrong = await scan("5", "m", { k: "x".repeat(20) }), none = await scan("5", "m", { k: undefined }); await scan("5", "m");
  assert.deepEqual([right.code, wrong.code, none.code], [401, 401, 401]); assert.equal(right.b, wrong.b, "คำตอบต้องไม่บอกว่ารหัสถูก"); assert.equal(store.pending().length, n0);
  assert.deepEqual((await call("GET", "/api/notify?room=pharmacy&since=" + last)).j.events.map(e => e.sound), ["key_rejected"]);
  assert.deepEqual(logs, [["scan_ip_rejected", { ip: "127.0.0.1", room: "pharmacy" }], ["scan_ip_rejected", { ip: "127.0.0.1", room: null }]]);
  assert.equal((await call("POST", "/api/scanner/check", { k: key })).code, 403); rooms.pharmacy.ips = ["127.0.0.1"];
  assert.equal((await scan("5", "m")).code, 201, "แก้ IP แล้วรายการเดิมที่กล่องเก็บไว้ต้องเข้า");
  fs.rmSync(d, { recursive: true }); assert.deepEqual(await chk({ k: key }), [503, '{"check":"rx1","result":"not_ready"}']); srv.closeAllConnections(); srv.close();
});
console.log(`PASS ${n}`);
