// ข้อมูลสมมติทั้งหมด: node scan-unit.mjs
import assert from "node:assert/strict";
import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import http from "node:http";
import { createStore, createScanServer, summarize, scanView, assertScanReport, parseThai, thaiSec } from "../NYFlow-Server/app/scan.mjs";
import { matchOnce } from "../NYFlow-Server/app/match.mjs";
const MIN = 6e4, tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "nyscan")), T0 = parseThai("2026-12-20 10:00:00");
let n = 0; const ok = async (name, f) => { await f(); n++; console.log("ok  " + name); };
const body = (hn, id, extra) => ({ code_type: "hn", code_value: hn, station: "OPD-RX-1", client_scan_id: id, ...extra });
const st = r => r.payload.status, raw = d => fs.readdirSync(d).map(f => fs.readFileSync(path.join(d, f), "utf8")).join("\n");
// ฐานจำลอง: visit/ใบยา ที่ "มาถึงฐานสำรอง" แล้ว
const fakeDb = v => async work => work(async (sql, a) => {
  if (sql.includes("MAX(vstdttm)")) { const x = v.filter(r => r.reg >= a[0] && r.reg <= a[1]).map(r => r.reg).sort().at(-1); return [{ t: x ?? null }]; }
  const mine = v.filter(r => Number(r.hn) === Number(a[0]) && // ovst.hn เป็น int(8)
    r.reg >= a[1] && r.reg <= a[2]);
  return (sql.includes("prsc p") ? mine.flatMap(r => (r.rx || []).map(([k, t]) => ({ k, t }))) : mine.filter(r => r.er).map(r => ({ k: r.vn, t: r.reg }))).sort((x, y) => y.t < x.t ? -1 : 1);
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
await ok("ข้อมูลการ์ดสแกน: 8 วัน เฉพาะ 5 ช่อง ซ่อน 1-4 ซ้ำอีกชั้น ไม่มียอดรวมให้ลบย้อน", () => {
  const good = { n: 9, med: 12, p25: 8, p75: 20, p80: 22, miss: 7, bad: 6, dup: 5 }, report = { updatedAt: "2026-12-20 10:00", days: { "2026-12-20": { pharmacy: good, er: { ...good, n: 3 } }, "2026-12-13": { er: { ...good, n: 0 } }, "2026-12-12": { er: good } } };
  const v = scanView("ok", ["pharmacy", "er"], report, "2026-12-20"), last = v.days.at(-1), hid = { med: null, p25: null, p75: null, p80: null };
  assert.deepEqual(v.days.map(x => x.day), ["13", "14", "15", "16", "17", "18", "19", "20"].map(x => "2026-12-" + x));
  assert.deepEqual(last, { day: "2026-12-20", pharmacy: { n: 9, med: 12, p25: 8, p75: 20, p80: 22 }, er: { n: -1, ...hid } });
  assert.deepEqual(v.days[0], { day: "2026-12-13", pharmacy: null, er: { n: 0, ...hid } }); assert.ok(!/miss|bad|dup|12-12/.test(JSON.stringify(v)));
  for (let n = -1; n < 12; n++) { const x = scanView("ok", ["er"], { updatedAt: "", days: { "2026-01-01": { er: { ...good, n } } } }, "2026-01-01").days.at(-1).er; assert.equal(x.n, n > 0 && n < 5 ? -1 : n); assert.equal(x.med, n < 5 ? null : 12); }
  assert.deepEqual(scanView("off", [], null, "2026-12-20"), { state: "off", updatedAt: null, rooms: [], days: [] });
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
await ok("ปิดยอดรายวัน: ลบนาทีรายครั้ง แต่ยอดรวมยังอยู่", async () => {
  let t = T0; const d = tmp(), s = createStore({ dir: d, now: () => t }), db = [{ hn: "1", reg: at(2) }];
  for (let i = 0; i < 5; i++) { s.record("er", body("33300" + i, "q" + i)); db.push({ hn: "33300" + i, vn: i, er: 1, reg: at(-i - 1) }); }
  t += 3 * MIN; await matchOnce({ store: s, now: () => t, withDb: fakeDb(db) }); const before = structuredClone(s.report().days["2026-12-20"]);
  for (let k = 0; k < 4; k++) { t += 24 * 60 * MIN; s.settle([]); }
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(d, "scan-queue.json"))), { pending: [], ids: [], days: {} }); assert.deepEqual(s.report().days["2026-12-20"], before); assert.equal(before.er.med, 3);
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
  rooms.pharmacy.ips = []; assert.equal((await scan("5", "m")).code, 403); assert.equal((await call("POST", "/api/scanner/check", { k: key })).code, 403); rooms.pharmacy.ips = ["127.0.0.1"];
  fs.rmSync(d, { recursive: true }); assert.deepEqual(await chk({ k: key }), [503, '{"check":"rx1","result":"not_ready"}']); srv.closeAllConnections(); srv.close();
});
console.log(`PASS ${n}`);
