// หน้า Journey (public/journey.js) กับ DOM จำลองและข้อมูลสมมติ
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const code = readFileSync(new URL("../nyflow-insight/app/public/journey.js", import.meta.url), "utf8");
const st = med => ({ med, p25: med, p75: med, iqr: 0, p80: med });
const pct = v => ({ pct: v, bound: 0, hid: false });
const clinic = (id, label, step, er = false) => ({
  id, label, n: 100, erRetrospective: er,
  overall: { regToHx: st(10), hxToDr: st(step), regToDr: st(step + 10), regToRx: st(step + 20), dxAtToDr: st(5), hxCov: pct(99), drCov: pct(99), rx120: { ...pct(60), over: 40 } },
  bottlenecks: { labDeltaHx: 0, postLabMed: 5, postLabP80: 9, peakHour: er ? 4 : 8, peakN: 20 },
  flow: { total: 100, rxTotal: 90, routes: { no_dx: 100, lab_only: 0, xr_only: 0, lab_xr: 0 }, rxByRoute: { no_dx: 90, lab_only: 0, xr_only: 0, lab_xr: 0 }, outcomes: {} },
  routes: [], bands: [], lab: { total: 10, cov: pct(99), zeroToFour: pct(10), geFive: st(20) }, xr: { total: 10, cov: pct(99), stats: st(20) },
  heatmap: Array.from({ length: 24 }, (_, h) => ({ h, n: h === (er ? 4 : 8) ? 20 : 0, regToRx: st(200) })),
});
const report = { from: "2026-01-05", until: "2026-01-05", capabilities: { hasTimeCols: true }, clinics: [{ id: "all", label: "ทุกหน่วย", n: 300 }, clinic("10100", "OPD", 20), clinic("c0100", "NCD", 70), clinic("20100", "ER", 200, true)] };

async function page({ scan, tv = false, hash = "", click = null, type = null, rep = report }) {
  const els = {};
  const el = () => ({ innerHTML: "", textContent: "", className: "", on: {}, setAttribute() {}, addEventListener(k, f) { this.on[k] = f; }, querySelectorAll: () => [] });
  const cls = new Set(tv ? ["tv"] : []);
  const seg = el(), btns = ["20100"].map(clin => Object.assign(el(), { dataset: { clin } }));
  seg.querySelectorAll = s => s.includes("clin") ? btns : [];
  const typeBtns = ["all", "walkin", "appt"].map(t => Object.assign(el(), { dataset: { type: t } })), types = { ...el(), querySelectorAll: () => typeBtns, querySelector: () => null };
  const get = id => id === "typeSeg" ? (els.view?.innerHTML.includes('id="typeSeg"') ? types : null) : id === "flowClinSeg" ? (els.view?.innerHTML.includes(id) ? seg : null) : id === "flowModeSeg" ? null : els[id] ||= el();
  const document = { getElementById: get, querySelectorAll: () => [], body: { classList: { contains: c => cls.has(c), toggle: (c, on) => on ? cls.add(c) : cls.delete(c) } } };
  const ok = v => ({ ok: true, json: async () => v });
  const fetch = async u => u === "/api/journey" ? ok({ status: {}, today: rep, week: rep }) : scan === "fail" ? { ok: false, status: 500 } : ok({ scan });
  vm.runInNewContext(code, { document, fetch, location: { hash }, history: { replaceState() {} }, window: { addEventListener() {} }, setInterval() {}, console });
  await new Promise(r => setTimeout(r, 5));
  if (click) btns[0].on.click();
  if (type) typeBtns.find(b => b.dataset.type === type).on.click();
  return { view: els.view.innerHTML, alert: els.alert.innerHTML };
}
const off = { state: "off", rooms: [], receive: null, days: [] };
const on = { state: "ok", rooms: ["pharmacy"], receive: { today: null, week: null }, days: [] };

test("บอกสาเหตุที่ไม่มีเวลารับยาให้ตรงเรื่อง", async () => {
  const fail = await page({ scan: "fail" });
  assert.match(fail.view, /โหลดข้อมูลสแกนไม่ได้/);
  assert.match(fail.alert, /โหลดข้อมูลสแกนไม่ได้/);
  assert.doesNotMatch(fail.view, /ยังไม่ได้เปิดสแกน/);
  assert.match((await page({ scan: off })).view, /ยังไม่ได้เปิดสแกนที่ห้องยา/);
  assert.match((await page({ scan: { ...on, state: "error" } })).view, /ตัวรับสแกนไม่ทำงาน/);
  assert.match((await page({ scan: on })).view, /ยังไม่มีวันที่สแกนรับยาครบ 5 ครั้ง/);
});

test("เวลา ER แสดงพร้อมคำเตือน และไม่ใช้ตัดสินว่ารอนาน", async () => {
  const { view } = await page({ scan: off });
  assert.match(view, /<b>70 นาที<\/b><small><strong>NCD/, "ช่วงที่รอนานสุดต้องเป็น NCD ไม่ใช่ ER 200 นาที");
  const [waits, quality] = view.split("<h2>จุดที่รอนาน</h2>")[1].split("<h2>คุณภาพข้อมูล</h2>");
  assert.doesNotMatch(waits, /ER/);
  assert.match(quality, /ER: เวลาอาจคีย์ย้อนหลัง/);
  const er = (await page({ scan: off, hash: "#er" })).view;
  assert.match(er, /200 นาที/);
  assert.match(er, /อาจคีย์ย้อนหลัง/);
  assert.doesNotMatch(er, /จุดติดตาม<\/span>|class="ax hot|class="ax over/);
  const flow = (await page({ scan: off, hash: "#flow", click: true })).view;
  assert.match(flow, /เวลาของ ER อาจคีย์ย้อนหลัง/);
  assert.match(flow, /<div>04:00 น\.<\/div><b>20 ครั้ง/, "ชั่วโมงที่คนมามากสุดต้องอยู่ในตาราง");
});

test("จุดที่รอนานนับเกณฑ์แล็บตรงกับผังการไหล", async () => {
  // OPD ตามค่าที่ให้, NCD ปกติ, ER เกินทุกข้อแต่ห้ามขึ้น
  const lab = (slow, post) => {
    const set = (c, l, p) => ({ ...c, lab: { ...c.lab, geFive: st(l) }, bottlenecks: { ...c.bottlenecks, postLabMed: p } });
    return { ...report, clinics: [report.clinics[0], set(clinic("10100", "OPD", 20), slow, post), clinic("c0100", "NCD", 20), set(clinic("20100", "ER", 200, true), 300, 300)] };
  };
  for (const [slow, post, n, want] of [
    [44, 24, 0, []],
    [44, 25, 1, [/OPD: ผลแล็บออกแล้วรอพบแพทย์ ค่ากลาง 25 นาที/, /หลังผลแล็บ 25 นาที/]],
    [45, 24, 1, [/OPD: ตรวจแล็บค่ากลาง 45 นาที</, /ตรวจแล็บ 45 นาที/]],
    [60, 41, 1, [/OPD: ตรวจแล็บค่ากลาง 60 นาที · ผลแล็บออกแล้วรอพบแพทย์ ค่ากลาง 41 นาที/]],
    [null, null, 0, []],
  ]) {
    const rep = lab(slow, post), { view } = await page({ scan: off, rep });
    const waits = view.split("<h2>จุดที่รอนาน</h2>")[1].split("<h2>คุณภาพข้อมูล</h2>")[0];
    assert.match(waits, n ? new RegExp(`พบ ${n} จุด`) : /ไม่พบ</, `แล็บ ${slow} หลังผล ${post}`);
    for (const w of want) assert.match(waits, w);
    assert.doesNotMatch(waits, /ER/);
    const map = (await page({ scan: off, rep, hash: "#flow" })).view;
    assert.equal(/class="st-box hot"><span class="mut">3A/.test(map), n > 0, "ผังกับรายการต้องตรงกัน");
  }
  assert.match((await page({ scan: off, rep: lab(20, 41), tv: true })).view, /class="tv-one high">OPD: ผลแล็บออกแล้วรอพบแพทย์/);
});

test("ตารางรอแต่ละช่วงมีแล็บและเอกซเรย์ พร้อมไอคอนที่มีชื่อกำกับ", async () => {
  const routes = (l, x) => [{ id: "lab_only", n: 20, dxAtToDr: st(l) }, { id: "xr_only", n: 20, dxAtToDr: st(x) }];
  const set = (c, l, x, post) => ({ ...c, lab: { ...c.lab, geFive: st(l) }, xr: { ...c.xr, stats: st(x) }, routes: routes(post, 77), bottlenecks: { ...c.bottlenecks, postLabMed: post, postLabP80: post } });
  const rep = (l, x, post) => ({ ...report, clinics: [report.clinics[0], set(clinic("10100", "OPD", 20), l, x, post), report.clinics[2], set(clinic("20100", "ER", 20, true), l, x, post)] });
  const rowOf = (view, name) => view.split("<tr>").find(r => r.includes(`<span>${name}</span>`))?.split("</tr>")[0];
  const LAB = "รับสิ่งส่งตรวจ → ผลแล็บออก", LAB2 = "ผลแล็บออก → พบแพทย์", XR = "สั่งเอกซเรย์ → ถ่ายภาพ", XR2 = "ถ่ายภาพ → พบแพทย์";
  const { view } = await page({ scan: off, rep: rep(45, 300, 24), hash: "#opd" });
  assert.match(rowOf(view, LAB), /45 นาที.*จุดติดตาม.*ไม่ถึง 5 นาที \(10%\)/);
  assert.match(rowOf(view, LAB2), /24 นาที/);
  assert.doesNotMatch(rowOf(view, LAB2), /จุดติดตาม/);
  // เอกซเรย์ยังไม่มีเกณฑ์ นานแค่ไหนก็ห้ามให้สีแดง แต่แกนเวลาต้องยาวพอ
  assert.match(rowOf(view, XR), /300 นาที/);
  assert.match(rowOf(view, XR2), /77 นาที/);
  for (const n of [XR, XR2]) assert.doesNotMatch(rowOf(view, n), /จุดติดตาม|class="ax hot/);
  assert.match(view, /<span>300 นาที<\/span><\/span><\/th>/);
  const rows = view.match(/<th scope="row">.*?<\/th>/g).filter(r => r.includes('class="step"'));
  assert.equal(rows.length, 9);
  for (const r of rows) assert.match(r, /class="ics" aria-hidden="true"><svg.*<\/svg><\/span><span>[^<]+<\/span>/);
  assert.doesNotMatch(view, /undefined|NaN/);
  // ER: เห็นเวลาห้องแล็บและเอกซเรย์ได้ แต่ไม่ตัดสิน และไม่แสดงช่วงที่ใช้เวลาแพทย์
  const er = (await page({ scan: off, rep: rep(300, 300, 300), hash: "#er" })).view;
  assert.match(rowOf(er, LAB), /300 นาที/);
  assert.doesNotMatch(er, /จุดติดตาม<\/span>|class="ax hot/);
  for (const n of [LAB2, XR2]) assert.equal(rowOf(er, n), undefined);
  // กลุ่มเล็กหรือไม่มีคนส่งตรวจ
  const none = rep(null, null, null), o = none.clinics[1];
  o.lab.total = 0; o.xr.total = -1; o.routes = [];
  const v = (await page({ scan: off, rep: none, hash: "#opd" })).view;
  assert.match(rowOf(v, LAB), /class="mut">—</);
  assert.match(rowOf(v, XR), /ไม่ถึง 5/);
});

test("รอที่ห้องยา: วันนี้เป็นค่ากลาง และเข้าแข่งช่วงที่รอนานสุด", async () => {
  const days = [{ day: "2026-01-05", pharmacy: { n: 50, med: 95, p25: 80, p75: 99, p80: 101 } }];
  const { view } = await page({ scan: { ...on, days } });
  assert.match(view, /<b>95 นาที<\/b><small><strong>ห้องยา/);
});

test("โหมดทีวีเป็นกระดานแยก ไม่มีปุ่มหรือลิงก์ และเตือนเรื่อง ER", async () => {
  const { view } = await page({ scan: off, tv: true });
  assert.match(view, /class="tvb"/);
  assert.doesNotMatch(view, /<button|<a |คลิก|กดชื่อ/);
  assert.match(view, /เวลาอาจคีย์ย้อนหลัง/);
});

test("หน้า OPD เลือกดู walk-in หรือมาตามนัดได้ และหน้าอื่นไม่มีตัวเลือก", async () => {
  const part = (n, m) => ({ n, rx120: pct(m), regToHx: st(m), hxToDr: st(m + 1), regToDr: st(m + 2), regToRx: st(m + 3), lab: st(m + 4), labToDr: st(m + 5), xr: st(m + 6), xrToDr: st(null) });
  const rep = { ...report, clinics: report.clinics.map(c => c.id === "10100" ? { ...c, split: { walkin: part(63, 61), appt: part(37, 11) } } : { ...c, split: null }) };
  const all = (await page({ scan: off, rep, hash: "#opd" })).view;
  assert.match(all, /data-type="all" aria-pressed="true"/);
  assert.match(all, /แยกตามเวลาที่มาลงทะเบียน/);
  const w = (await page({ scan: off, rep, hash: "#opd", type: "walkin" })).view;
  assert.match(w, /data-type="walkin" aria-pressed="true"/);
  assert.match(w, /<span>Walk-in<\/span><b>63 ครั้ง/);
  assert.match(w, /62 นาที.*จุดติดตาม/s);
  const a = (await page({ scan: off, rep, hash: "#opd", type: "appt" })).view;
  assert.match(a, /<span>มาตามนัด<\/span><b>37 ครั้ง/);
  for (const m of [11, 12, 13, 14, 15, 16, 17]) assert.match(a, new RegExp(`<strong>${m} นาที</strong>`));
  assert.doesNotMatch(a, /แยกตามเวลาที่มาลงทะเบียน<|ถึงรับยาจริง|undefined|NaN|<strong>(61|62|20) นาที/);
  assert.doesNotMatch((await page({ scan: off, rep, hash: "#ncd" })).view, /typeSeg|Walk-in/);
  const none = (await page({ scan: off, hash: "#opd" })).view;
  assert.match(none, /อ่านข้อมูลนัดจาก HiWin ไม่ได้/);
  assert.doesNotMatch(none, /id="typeSeg"/);
});
