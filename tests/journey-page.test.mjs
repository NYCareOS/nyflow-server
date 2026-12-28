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

async function page({ scan, tv = false, hash = "", click = null, type = null, part = false, mode = null, rep = report }) {
  const els = {};
  const el = () => ({ innerHTML: "", textContent: "", className: "", on: {}, setAttribute() {}, addEventListener(k, f) { this.on[k] = f; }, querySelectorAll: () => [] });
  const cls = new Set(tv ? ["tv"] : []);
  const seg = el(), btns = ["20100"].map(clin => Object.assign(el(), { dataset: { clin } }));
  seg.querySelector = () => null;
  seg.querySelectorAll = s => s.includes("clin") ? btns : [];
  const typeBtns = ["all", "walkin", "appt"].map(t => Object.assign(el(), { dataset: { type: t } })), types = { ...el(), querySelectorAll: () => typeBtns, querySelector: () => null };
  const places = [], partBtns = ["x0100"].map(part => Object.assign(el(), { dataset: { part } })), partSeg = { ...el(), querySelectorAll: () => partBtns, querySelector: () => null };
  const modeBtn = Object.assign(el(), { dataset: { mode } }), modes = { ...el(), querySelectorAll: () => [modeBtn], querySelector: () => null };
  const get = id => id === "partSeg" ? (els.view?.innerHTML.includes(id) ? partSeg : null) : id === "typeSeg" ? (els.view?.innerHTML.includes('id="typeSeg"') ? types : null) : id === "flowClinSeg" ? (els.view?.innerHTML.includes(id) ? seg : null) : id === "flowModeSeg" ? (mode && els.view?.innerHTML.includes(id) ? modes : null) : els[id] ||= el();
  const document = { getElementById: get, querySelectorAll: () => [], body: { classList: { contains: c => cls.has(c), toggle: (c, on) => on ? cls.add(c) : cls.delete(c) } } };
  const ok = v => ({ ok: true, json: async () => v });
  const fetch = async u => u === "/api/journey" ? ok({ status: {}, today: rep, week: rep }) : scan === "fail" ? { ok: false, status: 500 } : ok({ scan });
  vm.runInNewContext(code, { document, fetch, location: { hash }, history: { replaceState(a, b, to) { places.push(to); } }, window: { addEventListener() {} }, setInterval() {}, console });
  await new Promise(r => setTimeout(r, 5));
  if (click) btns[0].on.click();
  if (type) typeBtns.find(b => b.dataset.type === type).on.click();
  if (mode) modeBtn.on.click();
  if (part) partBtns[0].on.click();
  return { places, view: els.view.innerHTML, alert: els.alert.innerHTML };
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
  assert.match(quality, /ER: เวลาอาจรวมเวลาตรวจรักษา/);
  const er = (await page({ scan: off, hash: "#er" })).view;
  assert.match(er, /200 นาที/);
  const warning = "เวลา ER อ้างอิงจากเวลาที่บันทึกใน HiWin ซึ่งอาจรวมระยะเวลาตรวจรักษาและการบันทึกย้อนหลัง จึงไม่ควรใช้ประเมินระยะเวลารอพบแพทย์โดยตรง";
  assert.ok(er.includes(warning));
  assert.doesNotMatch(er, /จุดติดตาม<\/span>|class="ax hot|class="ax over/);
  const flow = (await page({ scan: off, hash: "#flow", click: true })).view;
  assert.ok(flow.includes(warning));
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
    [44, 25, 1, [/OPD: ผลแล็บออกถึงแพทย์ตรวจเสร็จ ค่ากลาง 25 นาที/, /หลังผลแล็บ 25 นาที/]],
    [45, 24, 1, [/OPD: ตรวจแล็บค่ากลาง 45 นาที</, /ตรวจแล็บ 45 นาที/]],
    [60, 41, 1, [/OPD: ตรวจแล็บค่ากลาง 60 นาที · ผลแล็บออกถึงแพทย์ตรวจเสร็จ ค่ากลาง 41 นาที/]],
    [null, null, 0, []],
  ]) {
    const rep = lab(slow, post), { view } = await page({ scan: off, rep });
    const waits = view.split("<h2>จุดที่รอนาน</h2>")[1].split("<h2>คุณภาพข้อมูล</h2>")[0];
    assert.match(waits, n ? new RegExp(`พบ ${n} จุด`) : /ไม่พบ</, `แล็บ ${slow} หลังผล ${post}`);
    for (const w of want) assert.match(waits, w);
    assert.doesNotMatch(waits, /ER/);
    const map = (await page({ scan: off, rep, hash: "#flow" })).view;
    assert.deepEqual([...map.matchAll(/class="st-leg hot" data-leg="(\w+)"/g)].map(m => m[1]), [slow >= 45 ? "lab" : "", post >= 25 ? "labDr" : ""].filter(Boolean), "ลูกศรแดงกับรายการต้องตรงกัน");
  }
  assert.match((await page({ scan: off, rep: lab(20, 41), tv: true })).view, /class="tv-one high">OPD: ผลแล็บออกถึงแพทย์ตรวจเสร็จ/);
});

test("ตารางรอแต่ละช่วงมีแล็บและเอกซเรย์ พร้อมไอคอนที่มีชื่อกำกับ", async () => {
  const routes = (l, x) => [{ id: "lab_only", n: 20, dxAtToDr: st(l) }, { id: "xr_only", n: 20, dxAtToDr: st(x) }];
  const set = (c, l, x, post) => ({ ...c, lab: { ...c.lab, geFive: st(l) }, xr: { ...c.xr, stats: st(x) }, routes: routes(post, 77), bottlenecks: { ...c.bottlenecks, postLabMed: post, postLabP80: post } });
  const rep = (l, x, post) => ({ ...report, clinics: [report.clinics[0], set(clinic("10100", "OPD", 20), l, x, post), report.clinics[2], set(clinic("20100", "ER", 20, true), l, x, post)] });
  const rowOf = (view, name) => view.split("<tr>").find(r => r.includes(`<span>${name}</span>`))?.split("</tr>")[0];
  const LAB = "รับสิ่งส่งตรวจ → ผลแล็บออก", LAB2 = "ผลแล็บออก → แพทย์ตรวจเสร็จ", XR = "สั่งเอกซเรย์ → ถ่ายภาพ", XR2 = "ถ่ายภาพ → แพทย์ตรวจเสร็จ";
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
  assert.match(view, /เวลาอาจรวมเวลาตรวจรักษา/);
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

test("หน่วยไตเทียมแยกออกมา และหน่วยอื่นกดดูทีละคลินิกได้ โดยไม่ตัดสินสี", async () => {
  const none = st(null);
  const part = (id, label, n, m) => ({ id, label, n, few: false, rx120: pct(m), regToHx: st(m), hxToDr: st(m + 1), regToDr: st(m + 2), regToRx: st(m + 3), lab: none, labToDr: none, xr: none, xrToDr: none });
  const small = { ...part("a0100", "กายภาพบำบัด", 7, 0), few: true, rx120: null, regToHx: none, hxToDr: none, regToDr: none, regToRx: none };
  const slow = c => ({ ...c, lab: { ...c.lab, geFive: st(300) }, bottlenecks: { ...c.bottlenecks, postLabMed: 300 } });
  const rep = { ...report, clinics: [...report.clinics, slow(clinic("z0200", "หน่วยไตเทียม", 240)), { ...slow(clinic("other", "หน่วยอื่นรวมกัน", 175)), parts: [part("40100", "ทันตกรรม", 63, 31), part("x0100", "สุขภาพจิต", 40, 81), small, part("unnamed", "หน่วยที่ยังไม่มีชื่อในระบบ", 50, 21)] }] };
  const red = /จุดติดตาม<\/span>|กรอบแดง|st-box hot|class="ax (hot|over)|hm-cell hm-l[134]|undefined|NaN/;

  const hosp = (await page({ scan: off, rep })).view;
  assert.match(hosp, /<b>70 นาที<\/b><small><strong>NCD/, "ไตเทียมและหน่วยอื่นต้องไม่แข่งช่วงที่รอนานสุด");
  assert.match(hosp, /href="#flow\/z0200">หน่วยไตเทียม/);
  assert.match(hosp, /href="#flow\/other">ดูแยกคลินิก/);
  assert.doesNotMatch(hosp.split("<h2>จุดที่รอนาน</h2>")[1].split("<h2>คุณภาพข้อมูล</h2>")[0], /ไตเทียม|หน่วยอื่น/);

  const hd = (await page({ scan: off, rep, hash: "#flow/z0200" })).view;
  assert.match(hd, /data-clin="z0200" aria-pressed="true"/);
  assert.match(hd, /อยู่นานเพราะการรักษา ไม่ใช่การรอ/);
  assert.doesNotMatch(hd, red);
  assert.doesNotMatch(hd, /partSeg/);

  const all = (await page({ scan: off, rep, hash: "#flow/other" })).view;
  for (const x of ["40100", "x0100", "a0100", "unnamed"]) assert.match(all, new RegExp(`href="#flow/other/${x}"`));
  assert.match(all, /<strong>34 นาที<\/strong>/);
  assert.match(all, /7 ครั้ง · น้อยกว่า 10 ครั้ง ยังไม่แสดงเวลา/);
  assert.match(all, /ต้องขอรายชื่อหน่วยจาก IT/);
  assert.doesNotMatch(all, red);

  // กดเลือก กับเปิดจากที่อยู่ ต้องได้หน้าเดียวกัน
  const tap = await page({ scan: off, rep, hash: "#flow/other", part: true });
  assert.deepEqual(tap.places, ["#flow/other/x0100"]);
  assert.equal((await page({ scan: off, rep, hash: "#flow/other/x0100" })).view, tap.view);
  assert.match(tap.view, /data-part="x0100" aria-pressed="true"/);
  for (const m of [81, 82, 84]) assert.match(tap.view, new RegExp(`${m} นาที`));
  assert.doesNotMatch(tap.view, /(31|32|34|175) นาที/);
  assert.doesNotMatch(tap.view, red);
  const few = (await page({ scan: off, rep, hash: "#flow/other/a0100" })).view;
  assert.match(few, /รับบริการ 7 ครั้ง · น้อยกว่า 10 ครั้ง/);
  assert.doesNotMatch(few, /class="step"|undefined|NaN/);
  // ที่อยู่ที่ไม่มีจริงกลับไปหน้ารวม และเปลี่ยนหน่วยแล้วคลินิกที่เลือกต้องล้าง
  assert.match((await page({ scan: off, rep, hash: "#flow/other/zzz" })).view, /data-part="" aria-pressed="true"/);
  assert.deepEqual((await page({ scan: off, rep, hash: "#flow/other/x0100", click: true })).places, ["#flow/20100"]);
});

test("ผังการไหล: ช่องมีแต่ชื่อ เวลาอยู่บนลูกศร และ ER ไม่แสดงช่วงหลังผล", async () => {
  const opd = (await page({ scan: off, hash: "#flow/10100" })).view, er = (await page({ scan: off, hash: "#flow/20100" })).view;
  const boxes = [...opd.matchAll(/class="st-box [^"]*">([^<]*)<\/div>/g)].map(m => m[1]);
  assert.deepEqual(boxes, ["1. ลงทะเบียน", "2. ซักประวัติ", "3A. ห้องแล็บ", "3B. เอกซเรย์", "4. ห้องตรวจแพทย์", "5. รับยา"]);
  assert.match(opd, /data-leg="hx"><b>10 นาที/);
  assert.match(opd, /data-leg="dr"><b>20 นาที<\/b><small>ซักประวัติถึงตรวจเสร็จ \(ทุกคน\)/);
  assert.match(er, /data-leg="labDr"><b>ไม่แสดง/);
  assert.doesNotMatch(er, /st-leg hot|st-sum hot/);
});

test("4 เส้นทางบนจอแคบเป็นสี่แถว และกลุ่มที่ซ่อนไม่มีแถบหรือเปอร์เซ็นต์", async () => {
  const c = clinic("10100", "OPD", 20);
  c.flow.routes = { no_dx: 60, lab_only: -2, xr_only: -1, lab_xr: 0 };
  const view = (await page({ scan: off, rep: { ...report, clinics: [report.clinics[0], c, ...report.clinics.slice(2)] }, hash: "#flow/10100", mode: "sankey" })).view;
  const rows = view.split('class="route-rows"')[1].match(/<li>.*?<\/li>/g);
  assert.equal(rows.length, 4);
  assert.match(rows[0], /<b>60 ครั้ง \(60%\)<\/b>.*width:60%/);
  assert.match(rows[1], /<b>ซ่อน<\/b>/);
  assert.match(rows[2], /<b>&lt;5 ครั้ง<\/b>/);
  for (const r of rows.slice(1)) assert.doesNotMatch(r, /width:/);
});

test("ER เรียกเวลานี้ว่าบันทึกตรวจเสร็จ ส่วนหน่วยอื่นใช้ชื่อเดิม", async () => {
  const at = async (hash, mode = null) => (await page({ scan: off, hash, mode })).view;
  for (const v of [await at("#er"), await at("#flow/20100"), await at("#flow/20100", "sankey")]) {
    assert.match(v, /บันทึกตรวจเสร็จ/);
    assert.doesNotMatch(v, /แพทย์ตรวจเสร็จ|เวลาที่แพทย์ตรวจ/);
  }
  for (const v of [await at("#opd"), await at("#flow/10100", "sankey")]) {
    assert.match(v, /แพทย์ตรวจเสร็จ/);
    assert.doesNotMatch(v, /บันทึกตรวจเสร็จ/);
  }
});

test("หน้า ER แสดงจำนวนที่มีและไม่มีบันทึกแพทย์ และเว้นว่างเมื่อผลชุดเก่าไม่มีช่องนี้", async () => {
  const withRec = r => ({ ...report, clinics: report.clinics.map(c => c.id === "20100" ? { ...c, drRecord: r } : c) });
  const er = async rep => (await page({ scan: off, hash: "#er", rep })).view;
  const v = await er(withRec({ yes: 249, no: 309 }));
  assert.match(v, /มี 249 ครั้ง · ไม่มี 309 ครั้ง/);
  assert.match(v, /ยังไม่ทราบว่าใครเป็นผู้บันทึกเวลา/);
  assert.doesNotMatch(v, /พยาบาลกดแทน/);
  for (const rep of [report, withRec(null)]) assert.doesNotMatch(await er(rep), /บันทึกของแพทย์ใน HiWin/);
});

test("หน้า ER แสดงผลเช็กเวลาตรวจเสร็จ และบอกเหตุผลเมื่อไม่มีผล", async () => {
  const er = async (x, caps = report.capabilities) => (await page({ scan: off, hash: "#er", rep: { ...report, capabilities: caps, clinics: report.clinics.map(c => c.id === "20100" ? { ...c, ...x } : c) } })).view;
  const v = await er({ drRecord: { yes: 249, no: 309 }, stamp: { yes: { dr: 200, nr: 20, both: 9, neither: 20, noTime: 0 }, no: { nr: 280, neither: -2, noTime: -1 } } });
  const row = name => v.split(`<td>${name}</td>`)[1].split("</tr>")[0].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  assert.equal(row("ตรงกับพยาบาล"), "20 ครั้ง 8% 280 ครั้ง 91%");
  assert.equal(row("ตรงกับแพทย์"), "200 ครั้ง 80% —");
  assert.equal(row("ไม่ตรงกับใคร"), "20 ครั้ง 8% ซ่อน");
  assert.equal(row("ไม่มีเวลาตรวจเสร็จ"), "0 ครั้ง &lt;5 ครั้ง");
  assert.match(v, /ยังไม่ยืนยันว่าใครเป็นคนกด/);
  assert.match(v, /รอ IT ยืนยัน/);
  assert.match(await er({}), /เผยแพร่ก่อนมีผลเช็ก|ยังไม่มีผลเช็กของวันนี้/);
  assert.match(await er({}, { hasTimeCols: false }), /ยังอ่านเวลาตรวจเสร็จไม่ได้/);
});
