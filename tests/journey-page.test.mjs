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

async function page({ scan, tv = false, hash = "", click = null, rep = report }) {
  const els = {};
  const el = () => ({ innerHTML: "", textContent: "", className: "", on: {}, setAttribute() {}, addEventListener(k, f) { this.on[k] = f; }, querySelectorAll: () => [] });
  const cls = new Set(tv ? ["tv"] : []);
  const seg = el(), btns = ["20100"].map(clin => Object.assign(el(), { dataset: { clin } }));
  seg.querySelectorAll = s => s.includes("clin") ? btns : [];
  const get = id => id === "flowClinSeg" ? (els.view?.innerHTML.includes(id) ? seg : null) : id === "flowModeSeg" ? null : els[id] ||= el();
  const document = { getElementById: get, querySelectorAll: () => [], body: { classList: { contains: c => cls.has(c), toggle: (c, on) => on ? cls.add(c) : cls.delete(c) } } };
  const ok = v => ({ ok: true, json: async () => v });
  const fetch = async u => u === "/api/journey" ? ok({ status: {}, today: rep, week: rep }) : scan === "fail" ? { ok: false, status: 500 } : ok({ scan });
  vm.runInNewContext(code, { document, fetch, location: { hash }, history: { replaceState() {} }, window: { addEventListener() {} }, setInterval() {}, console });
  await new Promise(r => setTimeout(r, 5));
  if (click) btns[0].on.click();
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
