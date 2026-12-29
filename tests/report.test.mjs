// ออกรายงาน: กดปุ่มผ่านโค้ดหน้าเว็บจริงกับ DOM จำลอง ข้อมูลสมมติทั้งหมด
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const read = f => readFileSync(new URL(`../nyflow-insight/app/public/${f}`, import.meta.url), "utf8");
const [reportJs, compareJs, journeyJs] = ["report.js", "compare.js", "journey.js"].map(read);
const text = h => h.replace(/<[^>]*>/g, " ").replace(/&lt;/g, "<").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n)).replace(/\s+/g, " ");

const st = (med, p80 = med) => ({ med, p25: med, p75: med, iqr: 0, p80 });
const pct = (v, bound = 0, hid = false) => ({ pct: v, bound, hid });
const clinic = (id, label, n, rx120, regToRx, rxTotal = 50) => ({
  id, label, n, erRetrospective: id === "20100",
  overall: { regToHx: st(10), hxToDr: st(20), regToDr: st(30), regToRx, dxAtToDr: st(5), hxCov: pct(99), drCov: pct(99), rx120: { ...rx120, over: 40 } },
  bottlenecks: { labDeltaHx: 0, postLabMed: 5, postLabP80: 9, peakHour: 8, peakN: 20 },
  flow: { total: 100, rxTotal, routes: { no_dx: 100, lab_only: 0, xr_only: 0, lab_xr: 0 }, rxByRoute: { no_dx: 90, lab_only: 0, xr_only: 0, lab_xr: 0 }, outcomes: {} },
  routes: [], bands: [], lab: { total: 10, cov: pct(99), zeroToFour: pct(10), geFive: st(20) }, xr: { total: 10, cov: pct(99), stats: st(20) },
  heatmap: Array.from({ length: 24 }, (_, h) => ({ h, n: 0, regToRx: st(200) })),
});
const journey = (from, until, all, opd) => ({ from, until, capabilities: { hasTimeCols: true }, clinics: [
  { id: "all", label: "ทุกหน่วย", n: all }, clinic("10100", "OPD", opd, pct(63), st(83, 111)),
  clinic("c0100", "NCD", -1, pct(null, 0, true), st(null), -1), clinic("20100", "ER", 0, pct(null), st(null), 0),
  clinic("z0200", "ไตเทียม", -2, pct(88, 1), st(91)), clinic("other", "อื่น", 41, pct(47, -1), st(72)),
] });
const DAY = journey("2026-12-23", "2026-12-23", 203, 87), FIX = journey("2026-12-14", "2026-12-20", 1503, 1207);
const scan = n => ({ state: "ok", rooms: ["pharmacy"], week: { from: FIX.from, until: FIX.until }, receive: { today: { n, days: 1, ...pct(61), med: 96, p80: 148 }, week: { n, days: 7, ...pct(71), med: 88, p80: 139 } }, days: [{ day: "2026-12-14", pharmacy: { n: 40, med: 21, p80: 38 } }, { day: "2026-12-15", pharmacy: { n: 3, med: null, p80: null } }] });
const REPORT = { version: "9.9.9-test", sample: false };

/** เปิดหน้าเว็บ แล้วกดปุ่มรายงาน คืนไฟล์และเอกสารที่ได้ */
async function open({ report, hash = "", week = false, tv = false, names = [], cmp = null, weekly = FIX, sc = scan(498), rounded = false, day = DAY }) {
  const els = {}, saved = [], docs = [], clicks = [], loc = { hash };
  const el = () => ({ clientWidth: 900, dataset: {}, style: {}, on: {}, html: "", attr: {}, classList: { toggle() {}, add() {}, remove() {}, contains: () => false }, setAttribute(k, v) { this.attr[k] = v; }, addEventListener(k, f) { this.on[k] = f; }, querySelector: () => null, querySelectorAll: () => [], focus() {}, append() {}, remove() {},
    get innerHTML() { return this.html; }, set innerHTML(v) { this.html = String(v); for (const [, id] of this.html.matchAll(/ id="(cmp\w+|repNote)"/g)) els[id] = el(); }, click() { if (this.download) saved.push({ name: this.download, blob: blobs.get(this.href) }); } });
  const blobs = new Map(), view = els.view = el(), body = { ...el(), classList: { contains: c => tv && c === "tv", toggle() {}, add() {}, remove() {} }, append(...x) { docs.push(...x); } };
  const document = { title: "NYFlow", body, createElement: el, querySelectorAll: () => [], addEventListener: (k, f) => { if (k === "click") clicks.push(f); },
    getElementById: i => /^cmp|^repNote|Seg$/.test(i) ? els[i] || null : i === "report" || i === "reportPage" ? null : els[i] ||= el() };
  let printed = null;
  const window = { addEventListener() {}, removeEventListener() {}, print() { printed = { html: docs.find(x => x.id === "report").innerHTML, page: docs.find(x => x.id === "reportPage").textContent, name: document.title }; } };
  const fetch = async u => ({ ok: true, json: async () => u === "/api/journey" ? { status: { fetchedAt: "2026-12-23 11:05" }, today: { ...day, rounded }, week: weekly, weekAt: "2026-12-21 06:05", ...(report ? { report } : {}) } : u.startsWith("/api/compare") ? cmp : { scan: sc } });
  const box = { v: JSON.stringify(names) }, URLx = Object.assign(class extends URL {}, { createObjectURL: b => { const k = `blob:${blobs.size}`; blobs.set(k, b); return k; }, revokeObjectURL() {} });
  const ctx = vm.createContext({ document, window, fetch, location: loc, history: { replaceState(a, b, to) { loc.hash = to; } }, localStorage: { getItem: () => box.v, setItem(k, v) { box.v = v; } }, URLSearchParams, URL: URLx, Blob, Intl, setTimeout, clearTimeout, setInterval() {}, console });
  for (const c of [reportJs, compareJs, journeyJs]) vm.runInContext(c, ctx);
  await new Promise(r => setTimeout(r, 10));
  if (week) els.tWeek.onclick ? els.tWeek.onclick() : els.tWeek.on.click();
  const html = () => view.innerHTML + (els.cmpOut?.innerHTML || "");
  return { html, saved, redraw: () => els.tToday.on.click(), kinds: () => [...html().matchAll(/data-rep="(\w+)"/g)].map(m => m[1]),
    async press(kind) { printed = null; for (const f of clicks) f({ target: { closest: q => q.includes("data-rep") ? { dataset: { rep: kind } } : null } }); await new Promise(r => setTimeout(r, 10)); return printed; } };
}
function parse(buf) {
  const out = [], s = buf.replace(/^\ufeff/, "");
  for (const l of s.trimEnd().split("\r\n")) out.push([...l.matchAll(/(?:"((?:[^"]|"")*)"|([^,]*))(?:,|$)/g)].slice(0, 16).map(m => m[1] !== undefined ? m[1].replace(/""/g, '"') : m[2] === "" ? "" : Number(m[2])));
  return out.slice(1).map(r => Object.fromEntries(out[0].map((h, i) => [h, r[i]])));
}
const csvOf = async f => { const b = Buffer.from(await f.blob.arrayBuffer()); assert.equal(b.subarray(0, 3).toString("hex"), "efbbbf", "Excel ต้องรู้ว่าเป็นภาษาไทย"); return parse(b.toString("utf8")); };

test("รายงาน: server ไม่ส่งสิทธิ์มา = ไม่มีปุ่ม และโหมดทีวีไม่มีปุ่ม", async () => {
  assert.deepEqual((await open({})).kinds(), []);
  assert.deepEqual((await open({ week: true })).kinds(), []);
  assert.deepEqual((await open({ report: REPORT, tv: true })).kinds(), []);
  assert.deepEqual((await open({ report: REPORT, weekly: null, week: true })).kinds(), [], "ยังไม่มีสัปดาห์ที่จบ ต้องไม่มีรายงาน");
});

test("รายงานวันนี้: PDF เท่านั้น ยอดปัดทีละ 5 และมีป้ายข้อมูลยังไม่ครบวัน", async () => {
  const p = await open({ report: REPORT });
  assert.deepEqual(p.kinds(), ["pdf"]);
  const d = await p.press("pdf"), t = text(d.html);
  assert.match(t, /ข้อมูลยังไม่ครบวัน/);
  assert.match(d.page, /ข้อมูลยังไม่ครบวัน/);
  assert.match(d.name, /2026-12-23-ยังไม่ครบวัน$/);
  for (const w of ["ราว 205 ครั้ง", "ราว 85 ครั้ง", "ราว 65%", "ราว 40 ครั้ง", "สแกนรับยา ราว 500 ครั้ง", "≥85%", "≤50%"]) assert.ok(t.includes(w), w);
  assert.doesNotMatch(t, /(?<!\d)(203|87|41|498) ครั้ง|(?<!\d)(63|61|88|47)%/, "เลขจริงของวันที่ยังไม่จบต้องไม่อยู่ในไฟล์");
  assert.match(t, /<5 ครั้ง/);
  await p.press("csv"); await p.press("png");
  assert.equal(p.saved.length, 0, "สั่ง CSV หรือ PNG ตรง ๆ ก็ต้องไม่ได้ไฟล์");
  p.redraw();
  assert.match(text(p.html()), /203 ครั้ง/, "ตั้งเป็นยอดตรง: หน้าจอต้องกลับเป็นเลขเดิมหลังออกรายงาน");
});

test("รายงานสัปดาห์: ใช้ชุดเดียวกับหน้าจอ และบอกที่มาครบ", async () => {
  const p = await open({ report: REPORT, week: true });
  assert.deepEqual(p.kinds(), ["pdf", "csv", "png"]);
  assert.match(text(p.html()), /14 ธ\.ค\. 2569 ถึง 20 ธ\.ค\. 2569/);
  const t = text((await p.press("pdf")).html);
  for (const w of ["ภาพรวมเวลารอทั้ง รพ.", "14 ธ.ค. 2569 ถึง 20 ธ.ค. 2569", "ทุกหน่วย ทุกประเภทการมา", "21 ธ.ค. 2569 06:05 น.", "ออกรายงาน", "NYFlow Insight 9.9.9-test", "1,503 ครั้ง", "1,207 ครั้ง", "63%", "≥88%", "≤47%", "ซ่อน", "เวลา ER อ้างอิงจากเวลาที่บันทึกใน HiWin ซึ่งอาจรวมระยะเวลาตรวจรักษาและการบันทึกย้อนหลัง จึงไม่ควรใช้ประเมินระยะเวลารอพบแพทย์โดยตรง", "ยังไม่รวมรอรับยา", "ค่ากลาง ครึ่งหนึ่งใช้เวลาไม่เกินนี้"]) assert.ok(t.includes(w), w);
  assert.doesNotMatch(t, /ราว|ข้อมูลสมมติ|undefined|NaN|null/);
  const s = await open({ report: { ...REPORT, sample: true }, week: true });
  const d = await s.press("pdf");
  assert.match(text(d.html), /ข้อมูลสมมติ ห้ามใช้ตัดสินใจ/);
  assert.match(d.page, /ข้อมูลสมมติ/);
});

test("หน้าจอวันนี้ที่ปัดแล้ว: เขียนว่าราวทุกยอด สัปดาห์ที่จบแล้วเป็นเลขตรง", async () => {
  const p = await open({ report: REPORT, rounded: true }), t = text(p.html());
  assert.match(t, /ยอดวันนี้ปัดทีละ 5/);
  assert.match(t, /ราว 205 ครั้ง/);
  assert.doesNotMatch(t, /(?<!\d)(203|87|41|498) ครั้ง/);
  const w = text((await open({ report: REPORT, rounded: true, week: true })).html());
  assert.match(w, /1,503 ครั้ง/);
  assert.doesNotMatch(w, /ราว \d|ปัดทีละ 5/);
});

test("วันนี้มี 0–4: หน้าจอทุกมุมมองและ PDF เขียน 0–4 และอธิบาย ไม่บอกว่าเป็น 0", async () => {
  const few = structuredClone(DAY), er = few.clinics[3], opd = few.clinics[1], hid = pct(null, 0, true);
  er.n = -3; er.flow.rxTotal = -3; er.flow.outcomes = { home: -3, admit: -3, refer: -3, open: -3, other: -3 }; er.flow.routes = { no_dx: -3, lab_only: -3, xr_only: -3, lab_xr: -3 }; er.flow.rxByRoute = { ...er.flow.routes };
  er.routes = Object.keys(er.flow.routes).map(id => ({ id, n: -3, rxN: -3, hxToDr: st(null), regToDr: st(null), dxAtToDr: st(null) })); er.overall.rx120 = { ...hid, over: -3 };
  opd.flow.routes.lab_only = -3; opd.heatmap = opd.heatmap.map(x => ({ h: x.h, n: x.h === 9 ? 85 : -3, regToRx: st(x.h === 9 ? 80 : null) }));
  for (const c of few.clinics.slice(1)) c.bands = ["before08", "08_10"].map(id => ({ id, n: -3, rx120: hid, regToRx: st(null) }));
  for (const hash of ["#hosp", "#opd", "#ncd", "#er", "#support", "#flow/10100", "#flow/20100", "#audit"]) {
    const t = text((await open({ report: REPORT, rounded: true, day: few, hash })).html());
    assert.match(t, /0–4 คือไม่มีเลยหรือมี 1–4 ครั้ง/, hash);
    assert.doesNotMatch(t, /-3(?!\d)|undefined|NaN|null/, hash);
  }
  const e = text((await open({ report: REPORT, rounded: true, day: few, hash: "#er" })).html());
  assert.match(e, /0–4 ครั้ง/);
  assert.doesNotMatch(e, /(?<![\d–.])0 ครั้ง/, "ห้ามบอกว่าไม่มีเลย");
  const p = await open({ report: REPORT, rounded: true, day: few }), d = text((await p.press("pdf")).html);
  assert.match(d, /0–4 ครั้ง/);
  assert.match(d, /0–4 ไม่มีเลยหรือมี 1–4 ครั้ง/);
  const f = text((await open({ report: REPORT, rounded: true, day: few, hash: "#flow/10100" })).html());
  assert.match(f, /09:00 น\./);
  assert.doesNotMatch(f, /03:00 น\./, "ชั่วโมงกลางคืนที่เป็น 0–4 ไม่ต้องยืดตาราง");
});

test("ผลสแกนของสัปดาห์ก่อน ต้องไม่ถูกแสดงหรือพิมพ์เป็นของสัปดาห์นี้", async () => {
  const old = { ...scan(498), week: { from: "2026-12-07", until: "2026-12-13" } }, p = await open({ report: REPORT, sc: old, week: true });
  for (const t of [text(p.html()), text((await p.press("pdf")).html)]) { assert.doesNotMatch(t, /498/); assert.match(t, /ผลสแกนของสัปดาห์นี้ยังรอจับคู่ให้ครบ/); }
});

test("รายงาน CSV: แยก 0, <5, ซ่อน และไม่มีข้อมูล", async () => {
  const p = await open({ report: { ...REPORT, sample: true }, week: true });
  await p.press("csv");
  const rows = await csvOf(p.saved[0]), v = (u, m) => { const r = rows.find(x => x["จุดบริการ"] === u && x["ตัวชี้วัด"] === m); return [r["ค่า"], r["สถานะ"]]; };
  assert.deepEqual(v("ทั้ง รพ.", "รับบริการ"), [1503, "ตัวเลข"]);
  assert.deepEqual(v("NCD", "รับบริการ"), ["", "<5"]);
  assert.deepEqual(v("ER", "รับบริการ"), [0, "ตัวเลข"]);
  assert.deepEqual(v("ไตเทียม", "รับบริการ"), ["", "ซ่อน"]);
  assert.deepEqual(v("NCD", "ลงทะเบียนถึงห้องยา (ค่ากลาง)"), ["", "มีเวลาไม่ถึง 5 ครั้ง"]);
  assert.deepEqual(v("ER", "ลงทะเบียนถึงห้องยา (ค่ากลาง)"), ["", "ไม่มีข้อมูล"]);
  assert.deepEqual(v("OPD", "ลงทะเบียนถึงห้องยา (8 ใน 10 ไม่เกิน)"), [111, "ตัวเลข"]);
  const names = u => rows.filter(r => r["จุดบริการ"] === u).map(r => r["ตัวชี้วัด"]).join("|");
  assert.match(names("ER"), /ซักประวัติถึงบันทึกตรวจเสร็จ/);
  assert.doesNotMatch(names("ER"), /แพทย์ตรวจเสร็จ/);
  assert.match(names("OPD"), /ซักประวัติถึงแพทย์ตรวจเสร็จ/);
  assert.deepEqual(v("NCD", "ถึงห้องยาใน 120 นาที"), ["", "ซ่อน"]);
  assert.deepEqual(v("ไตเทียม", "ถึงห้องยาใน 120 นาที"), [88, "อย่างน้อย"]);
  assert.deepEqual(v("อื่น", "ถึงห้องยาใน 120 นาที"), [47, "ไม่เกิน"]);
  assert.deepEqual(v("ห้องยา (ทั้ง รพ.)", "สแกนรับยา"), [498, "ตัวเลข"]);
  for (const r of rows) {
    for (const h of ["รายงาน", "ตั้งแต่", "ถึง", "ตัวกรอง", "หน่วยนับ", "สถานะ", "นิยาม", "ข้อมูลล่าสุดเมื่อ", "ออกรายงานเมื่อ", "รุ่นระบบ"]) assert.ok(r[h], h);
    assert.match(r["ชนิดข้อมูล"], /ข้อมูลสมมติ/);
    if (r["จุดบริการ"] === "ER" && r["หน่วยนับ"] === "นาที") assert.match(r["ข้อควรระวัง"], /การบันทึกย้อนหลัง/);
  }
});

test("รายงาน OPD และ NCD: ปุ่มตามช่วง ตัวเลขชุดเดียวกับหน้าจอ และแต่ละหน่วยได้ของตัวเอง", async () => {
  for (const hash of ["#opd", "#ncd"]) {
    assert.deepEqual((await open({ hash, week: true })).kinds(), [], "server ไม่ส่งสิทธิ์มา");
    assert.deepEqual((await open({ report: REPORT, hash })).kinds(), ["pdf"]);
    assert.deepEqual((await open({ report: REPORT, hash, week: true })).kinds(), ["pdf", "csv", "png"]);
  }
  for (const hash of ["#er", "#support"]) assert.deepEqual((await open({ report: REPORT, hash, week: true })).kinds(), [], hash);
  const p = await open({ report: REPORT, hash: "#opd", week: true }), d = await p.press("pdf"), t = text(d.html);
  for (const w of ["เวลารอ OPD", "14 ธ.ค. 2569 ถึง 20 ธ.ค. 2569", "1,207 ครั้ง", "63%", "ยังไม่รวมรอรับยา", "รอนานที่ช่วงไหน"]) assert.ok(t.includes(w), w);
  assert.doesNotMatch(t, /undefined|NaN|null|-\d/);
  assert.equal(d.name, "NYFlow-เวลารอ-OPD-2026-12-14_2026-12-20");
  await p.press("csv");
  const rows = await csvOf(p.saved[0]), v = m => { const r = rows.find(x => x["ตัวชี้วัด"] === m); return [r["ค่า"], r["สถานะ"]]; };
  assert.deepEqual(v("รับบริการ"), [1207, "ตัวเลข"]);
  assert.deepEqual(v("ถึงห้องยาใน 120 นาที"), [63, "ตัวเลข"]);
  assert.deepEqual([...new Set(rows.map(r => r["จุดบริการ"]))], ["OPD", "ห้องยา (ทั้ง รพ.)"]);
  const n = await open({ report: REPORT, hash: "#ncd", week: true });
  assert.match(text((await n.press("pdf")).html), /<5 ครั้ง/);
  await n.press("csv");
  const few = (await csvOf(n.saved[0])).find(r => r["ตัวชี้วัด"] === "รับบริการ");
  assert.deepEqual([few["จุดบริการ"], few["ค่า"], few["สถานะ"]], ["NCD", "", "<5"]);
});

test("รายงาน OPD วันนี้: ปัดทีละ 5 มีป้าย และหน้าจอกลับเป็นเลขเดิม", async () => {
  const p = await open({ report: REPORT, hash: "#opd" }), t = text((await p.press("pdf")).html);
  for (const w of ["ข้อมูลยังไม่ครบวัน", "ราว 85 ครั้ง", "ราว 65%"]) assert.ok(t.includes(w), w);
  assert.doesNotMatch(t, /(?<!\d)87 ครั้ง|(?<!\d)63%/);
  await p.press("csv"); await p.press("png");
  assert.equal(p.saved.length, 0);
  p.redraw();
  assert.match(text(p.html()), /87 ครั้ง/);
});

const cmp = { today: "2026-12-23", mode: "ba", unit: "10100", type: "all", ctl: "", have: { from: "2026-01-05", until: "2026-12-20", weeks: 50 }, spanA: { from: "2026-10-05", until: "2026-11-01", weeks: 4, done: 4 }, spanB: { from: "2026-11-16", until: "2026-12-13", weeks: 4, done: 4 }, wash: 2, change: "2026-11-02", state: "ok",
  a: { med: 106, p80: 162, pass: 60, n: 2480, used: 4 }, b: { med: 89, p80: 135, pass: 73, n: 2475, used: 4 }, diff: { med: -17, lo: -24, hi: -10, p80: -27, pass: 13 }, trend: null, control: null, verdict: "down", trust: "fair", why: [], warn: [],
  weeks: [["2026-10-05", "a", 107], ["2026-10-12", "a", 105], ["2026-11-02", "wash", null], ["2026-11-16", "b", 89], ["2026-11-23", "b", 88]].map(([w, part, med]) => ({ w, part, med, quiet: 0 })) };
const openCmp = name => open({ report: REPORT, cmp, hash: "#cmp/ba/10100/all/none/2026-11-02/4/2", names: [["10100/2026-11-02", name]] });

test("รายงานเปรียบเทียบ: ตัวเลขตรงกับ server และข้อความไม่กลายเป็นสูตร", async () => {
  const p = await openCmp('=HYPERLINK("http://x")');
  assert.deepEqual(p.kinds(), ["pdf", "csv", "png"]);
  await p.press("csv");
  const raw = Buffer.from(await p.saved[0].blob.arrayBuffer()).toString("utf8"), rows = await csvOf(p.saved[0]);
  const v = (a, m) => rows.filter(r => r["ช่วง"] === a && r["ตัวชี้วัด"] === m).map(r => r["ค่า"]);
  assert.deepEqual([v("ก่อน", "ค่ากลาง"), v("หลัง", "ค่ากลาง"), v("ส่วนต่าง", "ค่ากลาง"), v("ก่อน", "8 ใน 10 ไม่เกิน"), v("หลัง", "ถึงห้องยาใน 120 นาที"), v("หลัง", "จำนวนครั้งที่ใช้คิด")], [[106], [89], [-17], [162], [73], [2475]]);
  assert.deepEqual(rows.filter(r => r["ช่วง"].startsWith("รายสัปดาห์")).map(r => [r["ตั้งแต่"], r["ค่า"], r["สถานะ"]]), cmp.weeks.map(w => [w.w, w.med ?? "", w.med === null ? "ไม่มีข้อมูล" : "ตัวเลข"]));
  assert.doesNotMatch(raw, /(^|,)"\s*[=+@-]/m);
  const d = await p.press("pdf");
  assert.doesNotMatch(d.html, /undefined|NaN|<img/);
  assert.match(text(d.html), /106 นาที 89 นาที/);
});

test("รายงาน CSV: ข้อความที่ขึ้นต้นเหมือนสูตรต้องถูกกัน แต่เลขติดลบยังเป็นตัวเลข", () => {
  const ctx = vm.createContext({ document: {}, window: {}, Intl });
  vm.runInContext(reportJs, ctx);
  const line = u => ctx.window.nyflowReport.csv({ title: "t", rows: [{ unit: u, metric: "m", val: [-17, "ตัวเลข"], of: "นาที", def: "d" }], dataAt: "x", madeAt: "x", version: "1" }).split("\r\n")[1];
  for (const x of ["=1+1", "+1", "-1", "@SUM(A1)", " =1", "\t=1", "＝1"]) assert.match(line(x), /,"'/, JSON.stringify(x));
  assert.match(line("OPD"), /,"OPD",.*,-17,/);
  const cell = n => ctx.window.nyflowReport.VAL.count(n).join("|");
  assert.deepEqual([0, -1, -3, -2, null].map(cell), ["0|ตัวเลข", "|<5", "|0–4", "|ซ่อน", "|ไม่มีข้อมูล"]);
});

test("รายงานเปรียบเทียบ: ชื่อที่พิมพ์เองและมีเลขแบบ HN หรือเบอร์โทร ต้องไม่ติดไปในไฟล์", async () => {
  for (const name of ["เคส 0012345", "โทร 081-234-5678", "HN ๐๐๑๒๓๔๕", "a 1 2 3 4 5"]) {
    const p = await openCmp(name), d = await p.press("pdf");
    assert.ok(!d.html.includes(name) && !d.html.includes(name.split(" ").at(-1) + "”"), name);
    assert.match(text(d.html), /ตัดชื่อสิ่งที่เปลี่ยนออก/);
    await p.press("csv");
    assert.ok(!Buffer.from(await p.saved[0].blob.arrayBuffer()).toString("utf8").includes(name));
  }
  const p = await openCmp("เพิ่มช่อง 3 ปี 2569");
  assert.match(text((await p.press("pdf")).html), /เพิ่มช่อง 3 ปี 2569/);
});
