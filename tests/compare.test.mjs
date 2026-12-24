// หน้าเปรียบเทียบ: ข้อมูลสมมติทั้งหมด
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { CMP_UNITS, COMPARE_WORDS, CompareError, compare, createCompare, mondayOf, parseCompare, summarizeWeek, windowsOf } from "../nyflow-insight/app/compare.mjs";
import { addDays, assertAggregate } from "../nyflow-insight/app/report.mjs";

const TODAY = "2026-12-23", range = n => Array.from({ length: n }, (_, i) => i), sum = a => a.reduce((x, y) => x + y, 0), small = v => v > 0 && v < 5;
function rng(a) { return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const norm = r => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
const clock = m => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

/** รายการดิบสมมติของหนึ่งสัปดาห์ */
function rawWeek(r, monday, sizes, { shift = 0, appt = 0.4 } = {}) {
  return range(7).flatMap(i => sizes.flatMap(([cln, weekday, weekend]) => range(Math.round((i < 5 ? weekday : weekend) * (0.6 + 0.8 * r()))).map(() => {
    const m = 420 + Math.floor(r() * 300), d = addDays(monday, i), end = Math.min(1439, Math.max(m + 3, m + 20 + shift + Math.floor(r() * 170)));
    return { hn: 900000 + Math.floor(r() * 1e4), vstdttm: `${d} ${clock(m)}`, cln, is_appt: Number(r() < appt), rx_prtdttm: r() < 0.85 ? `${d} ${clock(end)}` : null };
  })));
}
/** สัปดาห์สมมติจากแบบจำลองความแกว่ง ใส่ผลที่รู้ค่าลง OPD ตั้งแต่สัปดาห์ cut */
function series({ seed, weeks, cut, effect = 0, slope = 0, flat = false }) {
  const r = rng(seed);
  return range(weeks).map(i => ({ at: TODAY, appt: true, quiet: 0, units: Object.fromEntries(CMP_UNITS.map((u, k) => {
    const mu = 80 + 12 * k + (flat ? 0 : norm(r) * 4) + (u === "10100" ? (i >= cut ? effect : 0) + slope * i : 0);
    return [u, [0, 1].map(() => { const m = {}; for (let j = 0; j < 120; j++) { const v = Math.max(3, Math.round(mu * Math.exp(norm(r) * 0.5))); m[v] = (m[v] || 0) + 1; } return { n: 120, m }; })];
  })) }));
}
const lay = (list, start) => Object.fromEntries(list.map((x, i) => [addDays(start, 7 * i), x]));
const BA = { mode: "ba", unit: "10100", type: "all", ctl: "", len: 4, wash: 2 };
/** สร้างชุดที่มีสัปดาห์ก่อนหน้า 13 สัปดาห์ และวันเริ่มที่ cut */
function planted(o, len = 13) {
  const n = 13 + len + 2 + len, cut = 13 + len, start = addDays("2026-12-14", -7 * (n - 1));
  return [lay(series({ weeks: n, cut, ...o }), start), { ...BA, len, date: addDays(start, 7 * cut) }];
}

test("ตัวเลขตรงกับที่คิดเองจากรายการดิบ และส่งออกได้แต่ยอดรวม", () => {
  const r = rng(5), start = "2026-09-07", raw = range(12).map(i => rawWeek(r, addDays(start, 7 * i), [["10100", 60, 5], ["c0100", 25, 0], ["20100", 70, 70], ["z0200", 30, 25], ["40100", 30, 6]], { shift: i > 5 ? -10 : 0 }));
  const weeks = lay(raw.map((rows, i) => ({ at: TODAY, ...summarizeWeek(rows, addDays(start, 7 * i)) })), start);
  // คิดแยก: เรียงนาทีจากรายการดิบ แล้วหยิบตำแหน่งกลาง ไม่ใช้ฟังก์ชันของหน้าเลย
  const minutes = t => Number(t.slice(11, 13)) * 60 + Number(t.slice(14));
  const own = (from, n, cln, type) => {
    const rows = raw.slice(from, from + n).flat().filter(x => (cln === "other" ? x.cln === "40100" : x.cln === cln) && (type === "all" || x.is_appt === (type === "appt" ? 1 : 0)));
    const t = rows.filter(x => x.rx_prtdttm).map(x => minutes(x.rx_prtdttm) - minutes(x.vstdttm)).sort((a, b) => a - b), at = q => { const p = (t.length - 1) * q, i = Math.floor(p); return Math.round(t[i] + (t[Math.ceil(p)] - t[i]) * (p - i)); };
    return { n: rows.length, timed: t.length, med: at(0.5), p80: at(0.8), pass: (100 * t.filter(x => x <= 120).length) / t.length };
  };
  let seen = 0;
  for (const unit of CMP_UNITS) for (const type of ["all", "walkin", "appt"]) for (const [i, k, la, lb] of [[0, 6, 4, 4], [2, 7, 4, 1], [1, 3, 1, 4]]) {
    const o = compare(weeks, { mode: "ab", unit, type, ctl: "", a: addDays(start, 7 * i), la, b: addDays(start, 7 * k), lb }, TODAY);
    if (unit === "10100") assert.equal(o.state, "ok");
    assertAggregate(o, COMPARE_WORDS);
    if (o.state !== "ok" || o.warn.includes("dropped")) continue;
    for (const [got, from, n] of [[o.a, i, la], [o.b, k, lb]]) {
      const want = own(from, n, unit, type);
      seen++;
      assert.deepEqual([got.med, got.p80], [want.med, want.p80], `${unit} ${type}`);
      assert.ok(Math.abs(got.n - want.timed) <= 2.5 * n && Math.abs(got.visits - want.n) <= 2.5 * n, "จำนวนครั้งห่างได้ไม่เกินที่ปัด");
      assert.ok(Math.abs(got.pass - want.pass) <= 100 * (5 * n) / want.timed + 1, "สัดส่วนห่างได้ไม่เกินที่ปัด");
    }
    assert.equal(o.diff.med, o.b.med - o.a.med);
  }
  assert.ok(seen >= 60, `ตรวจได้แค่ ${seen}`);
});

test("พบผลที่ใส่ไว้ และเตือนผิดไม่เกินที่ตั้งไว้เมื่อไม่มีผล", () => {
  const N = 120, rate = (o, len, ctl = "") => { let hit = 0, fair = 0; for (let s = 0; s < N; s++) { const [weeks, q] = planted({ seed: s * 7919 + 3, ...o }, len), r = compare(weeks, { ...q, ctl }, TODAY); if (["down", "up"].includes(r.verdict)) hit++; if (r.trust === "fair") fair++; } return [hit / N, fair / N]; };
  const none = rate({}, 13), month = rate({}, 4), real = rate({ effect: -15 }, 13, "c0100"), drift = rate({ slope: -0.5 }, 13, "c0100"), bare = rate({ effect: -15 }, 13);
  assert.ok(none[0] <= 0.05 && month[0] <= 0.05, `เตือนผิด ${none[0]} ${month[0]}`);
  assert.ok(real[0] >= 0.95 && real[1] >= 0.75, `พบผล ${real}`);
  assert.ok(drift[1] <= 0.05, `แนวโน้มเดิมถูกนับเป็นผล ${drift}`);
  assert.equal(bare[1], 0, "ไม่มีหน่วยเทียบต้องไม่ได้ป้ายเขียว");
});

test("เลื่อนช่วงแล้วลบกันไม่ได้ยอดกลุ่ม 1-4", () => {
  const start = "2026-08-31", K = 10;
  let hidden = 0;
  for (let s = 1; s <= 8; s++) {
    const r = rng(s), weeks = lay(range(K).map(i => ({ at: TODAY, ...summarizeWeek(rawWeek(r, addDays(start, 7 * i), [["10100", 60, s % 3], ["c0100", s % 2 ? 0.7 : 25, 0], ["20100", 40, 40], ["z0200", 12, s % 4], ["40100", 30, 2]], { appt: s % 3 ? 0.5 : 0.01 }), addDays(start, 7 * i)) })), start);
    const seen = new Map();
    for (const unit of CMP_UNITS) for (const type of ["all", "walkin", "appt"]) for (const len of [1, 4]) for (let i = 0; i + len <= K; i++) {
      const a = addDays(start, 7 * i), o = compare(weeks, { mode: "ab", unit, type, ctl: "", a, la: len, b: i ? start : addDays(start, 7 * (K - 1)), lb: 1 }, TODAY);
      if (!o.a) continue;
      seen.set([unit, type, len, i].join(), o.a);
      if (len === 1) { const n = weeks[a].units[unit].map(x => x.n); assert.ok(!small(sum(n)) && (type === "all" || !n.some(small)), `${unit} ${type} ${a} ${n}`); }
    }
    for (const [k, p] of seen) { const [u, t, l, i] = k.split(","), q = seen.get([u, t, l, Number(i) + 1].join()); assert.ok(p.n % 5 === 0 && p.visits % 5 === 0 && (!q || (p.n - q.n) % 5 === 0)); }
    hidden += sum(Object.values(weeks).flatMap(w => CMP_UNITS.flatMap(u => w.units[u].map(x => Number(small(x.n))))));
  }
  assert.ok(hidden > 20, "ชุดทดสอบต้องมีกลุ่มเล็กให้เจาะจริง");
});

test("สัปดาห์ที่มีหน่วยใดเล็กถูกตัดทั้งสัปดาห์ และสัดส่วนของกลุ่มเล็กไม่ออกไป", () => {
  const [weeks, o] = planted({ seed: 2 }, 4), win = windowsOf(o);
  weeks[win.a[0]].units.c0100 = [{ n: 3, m: { 50: 3 } }, { n: 0, m: {} }];
  const r = compare(weeks, o, TODAY);
  assert.equal(r.a.used, 3);
  assert.ok(r.warn.includes("dropped"));
  assert.equal(r.weeks.find(w => w.w === win.a[0]).med, null);
});

test("บอกตรง ๆ เมื่อช่วงทับกัน ยังไม่ครบ ไม่มีข้อมูล หรือข้อมูลน้อย", () => {
  const [weeks, o] = planted({ seed: 4, effect: -20 }, 4), c = x => compare(weeks, { ...o, ...x }, TODAY);
  assert.equal(compare(weeks, { mode: "ab", unit: "10100", type: "all", ctl: "", a: "2026-11-02", la: 4, b: "2026-11-23", lb: 4 }, TODAY).state, "overlap");
  assert.equal(c({ date: "2026-12-21" }).state, "notyet");
  assert.equal(c({ date: "2025-01-06" }).state, "nodata");
  assert.equal(compare({}, o, TODAY).have.until, null);
  const half = c({ date: "2026-11-23", wash: 1 });
  assert.deepEqual([half.state, half.spanB.done, half.spanB.weeks], ["ok", 3, 4]);
  assert.ok(half.warn.includes("partial") && half.trust !== "fair");
  const few = Object.fromEntries(Object.entries(weeks).slice(-3)), r = compare(few, { mode: "ab", unit: "10100", type: "all", ctl: "", a: Object.keys(few)[0], la: 1, b: Object.keys(few)[2], lb: 1 }, TODAY);
  assert.deepEqual([r.verdict, r.why, r.diff.lo], ["unsure", ["short"], null]);
  const five = Object.fromEntries(Object.entries(weeks).slice(-5)), k = Object.keys(five);
  assert.deepEqual(compare(five, { mode: "ab", unit: "10100", type: "all", ctl: "", a: k[3], la: 1, b: k[4], lb: 1 }, TODAY).why, ["short"], "เห็นแค่ 5 สัปดาห์ยังบอกความแกว่งปกติไม่ได้");
});

test("แนวโน้มเดิมและหน่วยเทียบที่เปลี่ยนด้วย ทำให้เชื่อได้น้อยลง", () => {
  const [weeks, o] = planted({ seed: 9, slope: -1.2, flat: true });
  const t = compare(weeks, o, TODAY);
  assert.equal(t.verdict, "down");
  assert.ok(t.trend.sig && t.why.includes("trend") && t.trust === "low");
  const [w2, o2] = planted({ seed: 9, effect: -20, flat: true });
  assert.equal(compare(w2, { ...o2, ctl: "c0100" }, TODAY).trust, "fair");
  assert.deepEqual([compare(w2, o2, TODAY).trust, compare(w2, o2, TODAY).why], ["low", ["noctl"]]);
  // เลือกสองช่วงเองต้องผ่านด่านเดียวกัน ไม่ว่าเลือกช่วงไหนเป็น A
  const pair = (q, flip, ws) => { const w = windowsOf(q), x = { mode: "ab", unit: "10100", type: "all", ctl: q.ctl || "", a: w.a[0], la: 13, b: w.b[0], lb: 13 }; return compare(ws, flip ? { ...x, a: x.b, b: x.a } : x, TODAY); };
  for (const flip of [false, true]) {
    const d = pair(o, flip, weeks), e = pair({ ...o2, ctl: "c0100" }, flip, w2), bare = pair(o2, flip, w2);
    assert.deepEqual([bare.trust, bare.why], ["low", ["noctl"]], "ไม่มีหน่วยเทียบต้องเชื่อได้น้อยเหมือนแบบก่อน/หลัง");
    assert.deepEqual([d.verdict, d.trust, d.why[0]], [flip ? "up" : "down", "low", "trend"]);
    assert.deepEqual([e.verdict, e.trust], [flip ? "up" : "down", "fair"]);
    assertAggregate(d, COMPARE_WORDS);
  }
  const k = Object.keys(w2), wide = compare(w2, { mode: "ab", unit: "10100", type: "all", ctl: "", a: k[8], la: 4, b: k.at(-4), lb: 4 }, TODAY);
  assert.ok(wide.trend === null && wide.why.includes("far") && wide.trust === "low");
  assertAggregate(wide, COMPARE_WORDS);
  for (const w of windowsOf(o2).b) w2[w].units.c0100 = w2[w].units.c0100.map(s => ({ ...s, m: Object.fromEntries(Object.entries(s.m).map(([k, n]) => [Math.max(1, k - 20) + k / 1e4, n])) }));
  for (const w of windowsOf(o2).b) w2[w].units.c0100 = w2[w].units.c0100.map(s => { const m = {}; for (const [k, n] of Object.entries(s.m)) m[Math.floor(k)] = (m[Math.floor(k)] || 0) + n; return { ...s, m }; });
  const c = compare(w2, { ...o2, ctl: "c0100" }, TODAY);
  assert.ok(c.why.includes("ctl") && c.trust === "low");
});

test("วันเริ่มกลางสัปดาห์นับทั้งสัปดาห์เป็นช่วงปรับตัว และสองฝั่งยาวเท่ากัน", () => {
  const w = windowsOf({ ...BA, date: "2026-10-07" });
  assert.deepEqual([w.a[0], w.a.at(-1), w.wash, w.b[0], w.b.length], ["2026-09-07", "2026-09-28", ["2026-10-05", "2026-10-12", "2026-10-19"], "2026-10-26", 4]);
  assert.equal(windowsOf({ ...BA, date: "2026-10-05", wash: 0 }).b[0], "2026-10-05");
  assert.equal(mondayOf("2026-10-11"), "2026-10-05");
});

test("รับเฉพาะตัวเลือกที่มีบนหน้า", () => {
  const p = s => parseCompare(new URLSearchParams(s));
  assert.deepEqual(p("mode=ba&date=2026-10-05&len=13&wash=0&unit=c0100&ctl=c0100"), { mode: "ba", unit: "c0100", type: "all", ctl: "", date: "2026-10-05", len: 13, wash: 0 });
  for (const s of ["", "date=2026-02-30", "date=2026-10-05&len=2", "date=2026-10-05&wash=3", "date=2026-10-05&unit=40100", "date=2026-10-05&type=x", "mode=ab&a=2026-10-05", "mode=z", "date=2026-10-05' OR 1=1"]) assert.throws(() => p(s), CompareError, s);
});

test("เติมข้อมูลทีละน้อย เก็บสิ่งที่อ่านได้ และไฟล์ไม่มี HN", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nyflow-cmp-")), file = path.join(dir, "compare.json"), logs = [];
  try {
    const r = rng(8), asked = [];
    let mode = "ok";
    const q = async (sql, [from]) => {
      asked.push([from, sql.includes("oapp")]);
      if (mode === "slow" && sql.includes("oapp")) throw Object.assign(new Error("x"), { errno: 1969 }); // MariaDB ตัดคำสั่ง: ไดรเวอร์ไม่ให้ code
      if (mode === "gone" && asked.length > 2) throw Object.assign(new Error("x"), { fatal: true, code: "PROTOCOL_CONNECTION_LOST" });
      return rawWeek(r, from, [["10100", 20, 2]]).map(({ is_appt, ...x }) => (sql.includes("oapp") ? { ...x, is_appt } : x));
    };
    const c = createCompare({ file, log: (...a) => logs.push(a) });
    assert.equal(await c.refresh(q, TODAY), 4);
    assert.deepEqual(asked.map(a => a[0]), ["2026-12-14", "2026-12-07", "2026-11-30", "2026-11-23"]);
    assert.doesNotMatch(fs.readFileSync(file, "utf8"), /hn|90\d{4}|:\d\d"/i);
    assert.equal(Object.keys(createCompare({ file }).weeks()).length, 4, "เปิดใหม่แล้วยังอยู่");
    asked.length = 0; mode = "gone";
    await assert.rejects(c.refresh(q, TODAY));
    assert.equal(Object.keys(c.weeks()).length, 6, "สองสัปดาห์ที่อ่านได้ต้องไม่หาย");
    asked.length = 0; mode = "slow";
    await c.refresh(q, TODAY);
    assert.equal(asked.filter(a => a[1]).length, 1, "ช้าครั้งเดียวแล้วไม่ถามซ้ำทั้งวัน");
    assert.equal(c.weeks()[asked[0][0]].appt, false);
    mode = "ok";
    while (await c.refresh(q, TODAY));
    assert.equal(Object.keys(c.weeks()).length, 106);
    asked.length = 0;
    await c.refresh(q, "2026-12-24");
    assert.deepEqual(asked.map(a => a[0]), ["2026-12-14", "2026-12-07"], "วันใหม่อ่านซ้ำเฉพาะสองสัปดาห์ล่าสุด");
  } finally { fs.rmSync(dir, { recursive: true }); }
});

// ---- หน้าเว็บ ----
const code = fs.readFileSync(new URL("../nyflow-insight/app/public/compare.js", import.meta.url), "utf8");
async function page({ width = 900, hash = "", names = [], answer, status = 200, hold = null }) {
  const els = {}, urls = [], places = [], loc = { hash }, box = { v: JSON.stringify(names) };
  const el = () => ({ clientWidth: width, on: {}, html: "", cls: new Set(), attr: {}, get classList() { return { toggle: (c, on) => { this.cls[on ? "add" : "delete"](c); } }; }, setAttribute(k, v) { this.attr[k] = v; }, focus() {}, get innerHTML() { return this.html; }, set innerHTML(v) { this.html = v; for (const [, id] of v.matchAll(/ id="(\w+)"/g)) els[id] = el(); }, addEventListener(k, f) { this.on[k] = f; }, querySelector: () => null });
  const window = { addEventListener() {} }, view = el();
  vm.runInNewContext(code, { window, setTimeout, clearTimeout, document: { getElementById: i => els[i] || null }, location: loc, history: { replaceState: (a, b, to) => { places.push(to); loc.hash = to; } }, localStorage: { getItem: () => box.v, setItem(k, v) { box.v = v; } }, URLSearchParams, console,
    fetch: async u => { urls.push(u); if (urls.length > 1 && hold) await hold; return { ok: status === 200, json: async () => answer(new URL(u, "http://x").searchParams) }; } });
  window.nyflowCompare.show(view);
  await new Promise(r => setTimeout(r, 5));
  const pick = (k, v) => els.cmpForm.on.change({ target: { dataset: { k }, value: v, tagName: "INPUT" } }), press = (w, d) => els[w].on.click({ target: { closest: q => (q.includes("act") === Boolean(d.act) ? { dataset: d, tagName: "BUTTON" } : null) } });
  return { loc, box, pick, press, rest: () => new Promise(r => setTimeout(r, 5)), form: els.cmpForm.innerHTML || view.innerHTML, out: els.cmpOut.innerHTML, chart: els.cmpChart?.innerHTML || "", urls, places, els, view, window };
}
const plain = h => h.replace(/<[^>]*>/g, "");
const from = weeks => p => compare(weeks, parseCompare(p), TODAY);
const at = o => `#cmp/ba/${o.unit}/${o.type}/${o.ctl || "none"}/${o.date}/${o.len}/${o.wash}`;

test("หน้าเว็บ: ประโยคสรุปตรงกับผล ไม่อ้างสาเหตุ และชื่อสิ่งที่เปลี่ยนไม่ออกจากเครื่อง", async () => {
  const [weeks, o] = planted({ seed: 9, effect: -20, flat: true }), r = compare(weeks, o, TODAY);
  const p = await page({ hash: at({ ...o, ctl: "c0100" }), names: [[`${o.unit}/${o.date}`, '<img src=x onerror=alert(1)>"']], answer: from(weeks) });
  assert.match(plain(p.out), new RegExp(`ถึงห้องยาเร็วขึ้น ${-r.diff.med} นาที \\(จาก ${r.a.med} เป็น ${r.b.med} นาที\\)`));
  assert.match(p.out, /เวลาเปลี่ยนหลังวันเริ่ม: เชื่อได้พอควร/);
  assert.match(p.out, /ไม่ได้พิสูจน์ว่าสิ่งที่เริ่มทำเป็นสาเหตุ/);
  assert.equal(p.out.match(/สาเหตุ/g).length, 1, "คำว่าสาเหตุมีได้เฉพาะในประโยคที่ปฏิเสธ");
  assert.doesNotMatch(p.out + p.view.innerHTML, /<img|undefined|NaN|null/);
  assert.doesNotMatch([...p.urls, ...p.places].join(), /img|onerror/);
  assert.match(p.chart, /class="cut"/);
  assert.doesNotMatch(p.chart, /NaN|undefined/);
});

test("หน้าเว็บ: บอกเหตุผลเมื่อเทียบไม่ได้ และไม่ล้างฟอร์มเมื่อหน้าโหลดซ้ำ", async () => {
  const [weeks, o] = planted({ seed: 4 }, 4);
  const p = await page({ hash: at({ ...o, date: "2026-12-21" }), answer: from(weeks) });
  assert.match(p.out, /ยังเทียบไม่ได้/);
  const html = p.view.innerHTML;
  p.window.nyflowCompare.show(p.view);
  assert.equal(p.view.innerHTML, html);
  assert.match((await page({ hash: "#cmp", answer: from(weeks) })).out, /เลือกวันเริ่มเปลี่ยน/);
  assert.match((await page({ hash: at(o), answer: from({}) })).out, /ข้อมูลไม่พอ[\s\S]*กำลังเติมข้อมูลย้อนหลัง/);
  assert.match((await page({ hash: at(o), status: 400, answer: () => ({ error: "<b>x" }) })).out, /&#60;b&#62;x/);
});

test("หน้าเว็บ: เชื่อได้น้อยต้องบอกข้อสงสัยในหัวข้อ และ A กับ B บอกวันที่กับปุ่มสลับ", async () => {
  const [weeks, o] = planted({ seed: 9, slope: -1.2, flat: true }), head = p => plain(p.els.cmpOut.innerHTML.match(/<h2 id="cmpHead"[^>]*>(.*?)<\/h2>/s)[1]);
  const p = await page({ hash: at({ ...o, ctl: "c0100" }), answer: from(weeks) });
  assert.match(head(p), /เวลาถึงห้องยาลดลง \d+ นาที แต่ลดอยู่ก่อนแล้ว จึงยังสรุปไม่ได้/);
  assert.ok(p.out.indexOf("เชื่อได้น้อย") < p.out.indexOf("<h2"), "ป้ายมาก่อนตัวเลข");
  const [w2, o2] = planted({ seed: 9, effect: -20, flat: true }), bare = await page({ hash: at(o2), answer: from(w2) });
  assert.match(head(bare), /แต่ยังไม่ได้เทียบกับหน่วยอื่น จึงยังสรุปไม่ได้/);
  assert.match(bare.out, /ยังไม่ได้เลือกหน่วยเทียบ/);
  const w = windowsOf(o2), ab = await page({ hash: `#cmp/ab/10100/all/none/${w.b[0]}/13/${w.a[0]}/13`, answer: from(w2) });
  assert.match(head(ab), /ช่วง A \(.*25\d\d.*\) เวลาถึงห้องยาสั้นกว่าช่วง B \(.*\) \d+ นาที แต่ยังไม่ได้เทียบกับหน่วยอื่น/, "ช่วงใหม่เป็นประธานเสมอ");
  assert.match(ab.out, /ช่วง B เกิดก่อนช่วง A/);
  assert.match(plain(ab.out), /ต่างกัน\s*ค่ากลาง.*?นาที.*?สั้นกว่า/s);
  ab.press("cmpOut", { act: "swap" });
  await ab.rest();
  assert.equal(ab.loc.hash, `#cmp/ab/10100/all/none/${w.a[0]}/13/${w.b[0]}/13`);
  assert.match(head(ab), /ช่วง B .*สั้นกว่าช่วง A/);
  const rev = await page({ hash: `#cmp/ab/10100/all/c0100/${w.b[0]}/13/${w.a[0]}/13`, answer: from(weeks) });
  assert.match(head(rev), /ช่วง A .*สั้นกว่าช่วง B .*แต่ลดอยู่ก่อนแล้ว/, "ทิศของตัวเลขกับแนวโน้มเดิมต้องไปทางเดียวกัน");
  assert.doesNotMatch(ab.els.cmpOut.innerHTML, /สลับให้|เร็วขึ้น|ช้าลง/);
});

test("หน้าเว็บ: ตัวเลือก ลิงก์ ชื่อ และผลต้องตรงกันเสมอ", async () => {
  const [weeks, o] = planted({ seed: 9, effect: -20, flat: true });
  let go;
  const p = await page({ hash: at({ ...o, ctl: "c0100" }), names: [[`10100/${o.date}`, "ช่องด่วน"]], answer: from(weeks), hold: new Promise(r => { go = r; }) }), out = () => p.els.cmpOut.innerHTML;
  assert.match(out(), /“ช่องด่วน”/);
  p.pick("wash", "0"); // ยังรอคำตอบ
  assert.ok(p.els.cmpOut.cls.has("stale") && p.els.cmpBusy.hidden === false && p.els.cmpOut.attr["aria-busy"] === "true");
  p.press("cmpForm", { k: "mode", v: "ab" });
  assert.match(out(), /กำลังคำนวณ/);
  assert.doesNotMatch(out(), /หลังวันเริ่ม/, "เปลี่ยนแบบแล้วผลของแบบเดิมต้องหาย");
  go(); await p.rest();
  assert.ok(!p.els.cmpOut.cls.has("stale") && /^#cmp\/ab\//.test(p.loc.hash));
  // กดเมนูเดิมซ้ำไม่ทำลิงก์หาย และเปิดลิงก์อื่นแล้วหน้าเปลี่ยนตาม
  const url = p.loc.hash;
  p.loc.hash = "#cmp"; p.window.nyflowCompare.show(p.view);
  assert.equal(p.loc.hash, url);
  p.loc.hash = at({ ...o, unit: "c0100" }); p.window.nyflowCompare.show(p.view); await p.rest();
  assert.match(plain(out()), /NCD/);
  assert.doesNotMatch(out(), /ช่องด่วน/, "ชื่อของงานหนึ่งต้องไม่ไปโผล่ในผลของหน่วยอื่น");
  const asked = p.urls.length;
  p.pick("date", "0002-10-05"); await p.rest();
  assert.equal(p.urls.length, asked, "พิมพ์ปีไม่จบยังไม่ถาม");
  assert.match(out(), /เลือกวันเริ่มเปลี่ยน/);
});

test("หน้าเว็บ: ป้ายตัวเลขบนกราฟไม่ทับกันแม้จอแคบหรือช่วงสั้น", async () => {
  const [weeks] = planted({ seed: 4 }, 4), k = Object.keys(weeks);
  const p = await page({ hash: `#cmp/ab/10100/all/none/${k.at(-2)}/1/${k.at(-1)}/1`, width: 310, answer: from(weeks) });
  const [a, b] = ["a", "b"].map(k => Number(p.chart.match(new RegExp(`<text x="([\\d.]+)" y="33"[^>]*class="num ${k}"`))[1]));
  assert.ok(b - a >= 87, `ป้าย A ต้องอยู่ซ้ายเหมือนจุดของมัน ${a} ${b}`);
});

test("หน้าเว็บ: รับปี พ.ศ. และรอพิมพ์จบก่อนคำนวณ", async () => {
  const [weeks, o] = planted({ seed: 9, effect: -20, flat: true }), be = `${Number(o.date.slice(0, 4)) + 543}${o.date.slice(4)}`;
  const p = await page({ hash: "#cmp/ba", answer: from(weeks) }), f = p.els.cmpForm.on, el = { dataset: { k: "date" }, type: "date", value: "", tagName: "INPUT" };
  for (const v of ["0002", "0025", "0256"]) { f.keydown({ target: el, key: "5" }); el.value = v + o.date.slice(4); f.change({ target: el }); }
  f.keydown({ target: el, key: "9" }); el.value = be; f.change({ target: el }); await p.rest();
  assert.equal(p.urls.length, 0, "ยังอยู่ในช่องยังไม่ถาม");
  f.focusout({ target: el }); await p.rest();
  assert.equal(p.urls.length, 1);
  assert.match(p.urls[0], new RegExp(`date=${o.date}`));
  assert.equal(el.value, o.date);
  assert.match(p.els.note_date.textContent, new RegExp(`${Number(o.date.slice(0, 4)) + 543}`));
  el.value = "1999-01-05"; f.focusout({ target: el }); await p.rest();
  assert.match(p.els.note_date.textContent, /ใช้ไม่ได้/);
  assert.match(p.loc.hash, /\/_\/4\/2$/, "ล้างวันแล้วลิงก์ต้องไม่ค้างวันเก่า");
  assert.equal(p.els.cmpBarTxt.textContent, "เลือกวันเริ่มเปลี่ยน");
});

test("หน้าเว็บ: ผลที่ยังไม่ชัดมีก้าวต่อไป และ ER เตือนข้อจำกัดของเวลาเสมอ", async () => {
  const [weeks, o] = planted({ seed: 9, effect: -20, flat: true });
  assert.match((await page({ hash: at(o), answer: from(weeks) })).out, /data-act="goto" data-to="ctl">เลือกหน่วยเทียบ</);
  const k = Object.keys(weeks), week = await page({ hash: `#cmp/ab/20100/all/none/${k.at(-20)}/1/${k.at(-15)}/1`, answer: p => ({ ...from(weeks)(p), unit: "20100", verdict: "unsure", trust: "none", why: [] }) });
  assert.match(week.out, /data-act="longer" data-to="4">ลองดูเป็นเดือน/, "ยาวได้เท่าที่ไม่ทับกัน");
  assert.match(week.out, /ER อาจรวมเวลาตรวจรักษาและการบันทึกย้อนหลัง/);
  assert.match(week.out, /ยังไม่รวมรอรับยา จึงไม่ใช่ผลตามเกณฑ์/);
  assert.match((await page({ hash: at({ ...o, date: "2026-12-21", wash: 0 }), answer: from(weeks) })).out, /ดูผลเบื้องต้นได้ตั้งแต่ 28 ธ\.ค\. 2569/);
  const odd = await page({ hash: at({ ...o, unit: "99999" }), answer: from(weeks) });
  assert.match(odd.out, /ลิงก์นี้มีตัวเลือกที่ระบบไม่รู้จัก/);
  assert.match(odd.urls[0], /unit=10100/);
});
