// ทดสอบการดึง ซ่อนกลุ่มเล็ก และแสดงเวลาคัดกรอง/อยู่ ER จาก NYFlow Link บนหน้า journey#er
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { createErLink, ER_LINK_WORDS, fullErLink, maskErLink, parseErLink } from "../nyflow-insight/app/er-link.mjs";
import { assertAggregate } from "../nyflow-insight/app/report.mjs";
import { JOURNEY_WORDS } from "../nyflow-insight/app/journey.mjs";
import { FEW } from "../nyflow-insight/app/publish.mjs";

const WORDS = new Set([...JOURNEY_WORDS, ...ER_LINK_WORDS]);
const KEY = "k".repeat(40);
const DAY = "2026-12-25";

function sampleBody(overrides = {}) {
  return {
    from: DAY,
    until: DAY,
    purged_days: 0,
    counts: { total: 22, closed: 18, open: 4, bound: 16, pending_bind: 6 },
    triage: { n: 20, med: 4, p25: 2, p75: 7, p80: 8, le5: 13, le10: 18, retro: 2 },
    los: { n: 18, med: 85, p25: 45, p75: 135, p80: 155, le240: 16, over2h: 6, over4h: 2, open_over2h: 1 },
    by_esi: {
      "ESI-1": { n: 1, los: { n: 1, med: 35, p25: 35, p75: 35, p80: 35 } },
      "ESI-2": { n: 5, los: { n: 5, med: 70, p25: 50, p75: 100, p80: 110 } },
      "ESI-3": { n: 10, los: { n: 8, med: 95, p25: 60, p75: 140, p80: 160 } },
      "ESI-4": { n: 6, los: { n: 4, med: 40, p25: 25, p75: 55, p80: 60 } },
      "ESI-5": { n: 0, los: { n: 0, med: null, p25: null, p75: null, p80: null } },
      unassigned: { n: 0, los: { n: 0, med: null, p25: null, p75: null, p80: null } },
    },
    by_disposition: { discharge: 11, admit: 5, refer: 2, opd: 0, lwbs: 0, dead: 0, other: 0, open: 4 },
    by_origin: { walk_in: 14, opd: 6, other_unit: 2, other_hospital: 0, unspecified: 0 },
    delay_reasons: {
      wait_doctor: 1, wait_lab_xray: 3, wait_observe: 2, wait_bed: 0,
      wait_refer_accept: 0, wait_refer: 0, wait_pharmacy: 0, wait_relative: 0, forgot_depart: 0, other: 0,
    },
    ...overrides,
  };
}

test("parseErLink ตรวจความถูกต้องของช่วงวันและผลรวม และปฏิเสธข้อมูลผิดรูป", () => {
  const raw = parseErLink(sampleBody(), DAY, DAY);
  assert.ok(raw);
  assert.equal(raw.counts.total, 22);
  assert.equal(raw.triage.med, 4);
  assert.equal(raw.los.med, 85);

  assert.equal(parseErLink(sampleBody({ from: "2026-12-24" }), DAY, DAY), null);
  assert.equal(parseErLink(sampleBody({ counts: { total: 22, closed: 10, open: 4, bound: 16, pending_bind: 6 } }), DAY, DAY), null);
  assert.equal(parseErLink(sampleBody({ triage: { n: 20, med: 2000, p25: 2, p75: 7, p80: 8, le5: 13, le10: 18, retro: 2 } }), DAY, DAY), null);
  assert.equal(parseErLink(null, DAY, DAY), null);
});

test("รหัสเหตุผลเกิน 2 ชม. ตรงกันทุกหน้า ถ้าขาดที่ใดที่หนึ่ง Insight จะไม่รับข้อมูล ER ทั้งก้อน", () => {
  const read = p => readFileSync(new URL("../" + p, import.meta.url), "utf8");
  const between = (text, start, end) => { const from = text.indexOf(start); assert.ok(from >= 0, start); return text.slice(from, text.indexOf(end, from)); };
  const codes = text => [...new Set(text.match(/\b(?:wait_[a-z_]+|forgot_depart|other)\b/g))].sort();
  const sql = read("nyflow-link/db/init/17_er_delay_reason.sql"), page = read("nyflow-link/app/triage.html"), server = read("nyflow-link/app/server.py");
  const want = codes(between(page, "const DELAY_REASONS = [", "];"));
  assert.equal(want.length, 10);
  for (const [where, text] of Object.entries({
    constraint: between(sql, "add constraint encounter_delay_reason_check", ");\n"),
    helper: between(sql, "p_delay not in (", ") then"),
    csv: between(server, "DELAY_LABELS = {", "}"),
    metrics: between(server, "'delay_reasons', json", "'other')"),
    origin: between(read("nyflow-link/app/origin_api.py"), "DELAY_REASONS = (", ")"),
    summary: between(read("nyflow-link/app/summary.html"), "const DELAY_LABEL = {", "}"),
    parser: between(read("nyflow-insight/app/er-link.mjs"), "DELAY_REASONS = [", "]"),
    journey: between(read("nyflow-insight/app/public/journey.js"), "const DELAY_LABEL = {", "}"),
  })) assert.deepEqual(codes(text), want, where);
});

test("maskErLink ซ่อนกลุ่ม 1-4 ทั้งชุด กันลบย้อนกลับ และไม่แสดงเปอร์เซ็นไทล์ของกลุ่ม <5", async () => {
  const raw = parseErLink(sampleBody(), DAY, DAY);
  const masked = await maskErLink(raw, { round: false });
  assertAggregate(masked, WORDS);

  // ESI-1 (n=1) และ ESI-4 LOS (n=4) ต้องถูกซ่อนเปอร์เซ็นไทล์เป็น null
  const esi1 = masked.byEsi.find(x => x.id === "ESI-1");
  const esi2 = masked.byEsi.find(x => x.id === "ESI-2");
  const esi4 = masked.byEsi.find(x => x.id === "ESI-4");
  assert.ok(esi1.n < 0, "ESI-1 n=1 ต้องซ่อน");
  assert.equal(esi1.los.med, null, "ESI-1 n=1 ห้ามแสดงค่ากลาง");
  assert.equal(esi2.los.med, 70, "ESI-2 n=5 แสดงค่ากลางได้");
  assert.equal(esi4.los.med, null, "ESI-4 los n=4 ห้ามแสดงค่ากลาง");

  // ตรวจ complementary suppression: open=4 ถูกซ่อน -> closed หรือ total อย่างน้อยหนึ่งตัวต้องซ่อนเพื่อกันลบย้อน
  assert.ok(masked.counts.open < 0);
  assert.ok(masked.counts.closed === -2 || masked.counts.total === -2, "ต้องซ่อนยอดคู่เพื่อกันลบย้อนหา open=4");

  // ตรวจ delay_reasons: wait_doctor=1, wait_lab_xray=3, wait_observe=2 ล้วน <5
  for (const k of ["wait_doctor", "wait_lab_xray", "wait_observe"]) {
    assert.ok(masked.delayReasons.find(x => x.id === k).n < 0);
  }
});

test("maskErLink แบบ round5 ปัดยอดทีละ 5 รวม 0 กับ 1-4 เป็น -3 และคงค่าเปอร์เซ็นไทล์กับ purgedDays", async () => {
  const raw = parseErLink(sampleBody({ purged_days: 3 }), DAY, DAY);
  const rounded = await maskErLink(raw, { round: true });
  assertAggregate(rounded, WORDS);
  assert.equal(rounded.rounded, true);
  assert.equal(rounded.purgedDays, 3);
  assert.equal(rounded.triage.med, 4);
  assert.equal(rounded.los.med, 85);
  // ESI-5 (0) และ ESI-1 (1) ต้องกลายเป็น FEW (-3) เหมือนกันในโหมด round5
  assert.equal(rounded.byEsi.find(x => x.id === "ESI-5").n, FEW);
  assert.equal(rounded.byEsi.find(x => x.id === "ESI-1").n, FEW);
});

test("fullErLink คงเลขเต็มทุกช่องและติดป้ายข้อมูลน้อยสำหรับกลุ่ม 1-9", () => {
  const raw = parseErLink(sampleBody(), DAY, DAY);
  const full = fullErLink(raw);
  assertAggregate(full, WORDS);
  assert.equal(full.counts.total, 22);
  assert.equal(full.counts.open, 4);
  assert.equal(full.triage.few, false);
  assert.equal(full.los.few, false);
  const esi1 = full.byEsi.find(x => x.id === "ESI-1");
  const esi3 = full.byEsi.find(x => x.id === "ESI-3");
  const esi5 = full.byEsi.find(x => x.id === "ESI-5");
  assert.equal(esi1.n, 1);
  assert.equal(esi1.few, true);
  assert.equal(esi1.los.med, 35);
  assert.equal(esi1.los.few, true);
  assert.equal(esi3.few, false);
  assert.equal(esi3.los.few, true); // los.n = 8 (< 10)
  assert.equal(esi5.few, false);
});

test("createErLink ปิดเมื่อไม่มีคีย์ คงแคชเมื่อล้มชั่วคราว และรองรับ week + period", async () => {
  const off = createErLink({ key: "", mode: "round5", now: () => DAY + " 10:00", log() {}, every: 5, get: () => assert.fail("ห้ามเรียก") });
  await off.refreshToday(DAY);
  assert.deepEqual(off.view("today"), { on: false });
  assert.deepEqual((await off.fetchPeriod({ from: DAY, until: DAY, kind: "day" })).masked, { on: false });

  let fail = false;
  const calls = [], logs = [];
  const get = async (u, opt) => {
    calls.push(u);
    assert.equal(opt.headers.Authorization, "Bearer " + KEY);
    if (fail) throw Object.assign(new Error("boom " + KEY), { cause: { code: "ECONNREFUSED" } });
    const sp = new URL(u).searchParams;
    const from = sp.get("from"), until = sp.get("until");
    return { ok: true, status: 200, json: async () => sampleBody({ from, until }) };
  };
  const el = createErLink({ key: KEY, mode: "round5", now: () => DAY + " 10:05", log: (...a) => logs.push(a), every: 5, get });

  await el.refreshToday(DAY);
  assert.equal(el.view("today").ok, true);
  assert.equal(el.view("today").rounded, true);
  assert.equal(el.viewFull("today").counts.open, 4);

  // สัปดาห์: เรียกซ้ำช่วงเดิมต้องใช้แคชไม่ยิงใหม่
  await el.refreshWeek("2026-12-14", "2026-12-20");
  await el.refreshWeek("2026-12-14", "2026-12-20");
  assert.equal(calls.filter(u => u.includes("2026-12-14")).length, 1);
  assert.equal(el.view("week").rounded, false);

  // ช่วงกำหนดเองรายเดือน
  const pMonth = await el.fetchPeriod({ from: "2026-11-01", until: "2026-11-30", kind: "month" });
  assert.equal(pMonth.masked.ok, true);
  assert.equal(pMonth.masked.rounded, false);
  assert.equal(pMonth.full.counts.total, 22);

  // เดือนที่ยังไม่จบ: ปัดเหมือนวันนี้ เลขเต็มยังตรง และตั้งเป็นยอดตรงแล้วไม่ปัด
  const open = { from: "2026-12-01", until: DAY, kind: "month", partial: true }, pOpen = await el.fetchPeriod(open);
  assert.equal(pOpen.masked.rounded, true);
  assert.equal(pOpen.full.counts.total, 22);
  assert.equal((await createErLink({ key: KEY, mode: "exact", now: () => DAY + " 10:05", log() {}, every: 5, get }).fetchPeriod(open)).masked.rounded, false);

  // ล้มชั่วคราว: ห้ามโยน error, ห้ามหลุดคีย์ใน log, และ period คืน ok: false
  fail = true;
  await el.refreshToday(DAY);
  await el.refreshToday(DAY);
  assert.equal(el.view("today").ok, true, "ยังใช้แคชที่สดอยู่ได้");
  assert.equal(logs.filter(x => x[0] === "er_link_failed").length, 1);
  assert.ok(!JSON.stringify(logs).includes(KEY), "ห้ามบันทึกคีย์ลง log");
  const pFail = await el.fetchPeriod({ from: "2026-10-01", until: "2026-10-31", kind: "month" });
  assert.deepEqual(pFail.masked, { on: true, ok: false });
});

const pageCode = readFileSync(new URL("../nyflow-insight/app/public/journey.js", import.meta.url), "utf8");
const mt = med => ({ med, p25: med, p75: med, iqr: 0, p80: med });
const pct = v => ({ pct: v, bound: 0, hid: false });
const erClin = {
  id: "20100", label: "ฉุกเฉิน ER", n: 20, erRetrospective: true,
  overall: { regToHx: mt(10), hxToDr: mt(50), regToDr: mt(60), regToRx: mt(70), dxAtToDr: mt(5), hxCov: pct(99), drCov: pct(99), rx120: { ...pct(60), over: 8 } },
  bottlenecks: { labDeltaHx: 0, postLabMed: 5, postLabP80: 9, peakHour: 10, peakN: 5 },
  flow: { total: 20, rxTotal: 15, routes: { no_dx: 20, lab_only: 0, xr_only: 0, lab_xr: 0 }, rxByRoute: { no_dx: 15, lab_only: 0, xr_only: 0, lab_xr: 0 }, outcomes: { home: 16, admit: 2, refer: 2 } },
  routes: [], bands: [], lab: { total: 5, cov: pct(99), zeroToFour: pct(10), geFive: mt(20) }, xr: { total: 5, cov: pct(99), stats: mt(20) },
  heatmap: Array.from({ length: 24 }, (_, h) => ({ h, n: h === 10 ? 5 : 0, regToRx: mt(70) })),
};
const makeRep = (full, er) => ({ from: DAY, until: DAY, full, rounded: !full, capabilities: { hasTimeCols: true }, clinics: [{ id: "all", label: "ทุกหน่วย", n: 20 }, { ...erClin, id: "10100", label: "OPD", erRetrospective: false }, { ...erClin, ...er }] });

/** เปิดหน้า Journey ด้วยข้อมูลสมมติ erLinkToday ใช้กับทุกช่วงเวลา */
async function renderPage({ erLinkToday, full = false, hash = "#er", scope = "today", tv = false, er = {} }) {
  const els = {};
  const el = () => ({ innerHTML: "", textContent: "", className: "", on: {}, setAttribute() {}, addEventListener(k, f) { this.on[k] = f; }, querySelectorAll: () => [] });
  const document = { getElementById: id => (els[id] ||= el()), querySelectorAll: () => [], body: { classList: { contains: c => tv && c === "tv", toggle() {} } } };
  const nyflowFull = full ? { isActive: () => true, syncSession() {}, syncAvailable() {}, onChange() {}, ready: Promise.resolve() } : undefined;
  const ok = v => ({ ok: true, json: async () => v });
  const fetch = async u => {
    if (u === "/api/full/journey") return ok({ status: {}, today: makeRep(true, er), week: makeRep(true, er), erLink: { today: erLinkToday, week: erLinkToday }, full: { user: "nyflow", via: "view_user" } });
    if (u === "/api/journey") return ok({ status: {}, today: makeRep(false, er), week: makeRep(false, er), erLink: { today: erLinkToday, week: erLinkToday } });
    return ok({ scan: { state: "off", rooms: [], receive: null, days: [] } });
  };
  vm.runInNewContext(pageCode, { document, fetch, location: { hash }, history: { replaceState() {} }, window: { addEventListener() {}, nyflowFull }, setInterval() {}, console });
  await new Promise(r => setTimeout(r, 10));
  if (scope === "week") els.tWeek.on.click();
  return { view: els.view.innerHTML, goal: els.goalPill.textContent };
}
const renderEr = async opt => (await renderPage(opt)).view;

test("หน้า journey#er แสดงกล่อง NYFlow Link แยกจาก HiWin ทั้งโหมดปกติ โหมดเลขเต็ม และเมื่ออ่านไม่ได้", async () => {
  const raw = parseErLink(sampleBody({ purged_days: 2 }), DAY, DAY);
  const maskedToday = { on: true, ok: true, at: DAY + " 15:15", ...(await maskErLink(raw, { round: true })) };
  const fullToday = { on: true, ok: true, at: DAY + " 15:15", ...fullErLink(raw) };

  const htmlMasked = await renderEr({ erLinkToday: maskedToday, full: false });
  assert.match(htmlMasked, /เวลาคัดกรองและอยู่ใน ER จาก NYFlow Link/);
  assert.match(htmlMasked, /4 นาที/);
  assert.match(htmlMasked, /85 นาที/);
  assert.match(htmlMasked, /ห้ามนำยอดมาบวกกัน/);
  assert.match(htmlMasked, /เวลารอแพทย์จริง \(ESI Time-to-Doctor\) ยังไม่มีใน NYFlow Link/);
  assert.match(htmlMasked, /พ้นระยะเก็บข้อมูลรายเคส/);
  assert.doesNotMatch(htmlMasked, /จุดติดตาม<\/span>|class="ax hot|class="ax over/);

  const htmlFull = await renderEr({ erLinkToday: fullToday, full: true });
  assert.match(htmlFull, /22 ราย/);
  assert.match(htmlFull, /ข้อมูลน้อย/);
  assert.match(htmlFull, /บันทึกเวลาคัดกรองย้อนหลัง/);
  assert.match(htmlFull, /รอผลแล็บ\/เอกซเรย์/);
  assert.doesNotMatch(htmlFull, /จุดติดตาม<\/span>|class="ax hot|class="ax over/);

  const htmlDown = await renderEr({ erLinkToday: { on: true, ok: false }, full: false });
  assert.match(htmlDown, /อ่านข้อมูลจาก NYFlow Link ไม่ได้ชั่วคราว/);
  assert.match(htmlDown, /เวลาใน ER จาก HiWin/);

  const htmlOff = await renderEr({ erLinkToday: { on: false }, full: false });
  assert.doesNotMatch(htmlOff, /เวลาคัดกรองและอยู่ใน ER จาก NYFlow Link/);
});

const linkToday = async (over = {}, full = false) => {
  const raw = parseErLink(sampleBody(over), DAY, DAY);
  assert.ok(raw, "ข้อมูลตัวอย่างต้องผ่านการตรวจ");
  return { on: true, ok: true, at: DAY + " 15:15", ...(full ? fullErLink(raw) : await maskErLink(raw, { round: true })) };
};
const reasons = over => ({ delay_reasons: { ...sampleBody().delay_reasons, wait_doctor: 0, wait_lab_xray: 0, wait_observe: 0, ...over } });
const bigLos = { counts: { total: 60, closed: 50, open: 10, bound: 50, pending_bind: 10 }, los: { n: 50, med: 100, p25: 45, p75: 135, p80: 155, le240: 40, over2h: 40, over4h: 10, open_over2h: 7 },
  by_esi: { ...sampleBody().by_esi, unassigned: { n: 38, los: { n: 32, med: 90, p25: 40, p75: 130, p80: 150 } } }, by_disposition: { ...sampleBody().by_disposition, discharge: 43, open: 10 }, by_origin: { ...sampleBody().by_origin, walk_in: 52 } };
const kpis = html => [...html.matchAll(/<div class="kpi ?([^"]*)"><span>(.*?)<\/span><b>(.*?)<\/b>/g)].map(m => ({ cls: m[1], name: m[2], val: m[3] }));
const whyRows = html => [...(html.match(/<section class="why">[\s\S]*?<\/section>/)?.[0] || "").matchAll(/<li(?: class="oth")?><span>(.*?)<\/span><span class="why-bar" aria-hidden="true">(.*?)<\/span><strong>(.*?)<\/strong><\/li>/g)].map(m => ({ name: m[1], bar: Number(m[2].match(/width:(\d+)%/)?.[1] ?? 0), val: m[3] }));

test("หน้า ER ขึ้นต้นด้วยเคสที่ค้างเกิน 2 ชม. ตอนนี้ และบอกว่านับเฉพาะเคสที่มาถึงวันนี้", async () => {
  const today = await renderEr({ erLinkToday: await linkToday(bigLos, true), full: true });
  assert.deepEqual(kpis(today)[0], { cls: "navy", name: "ค้างเกิน 2 ชม. ตอนนี้", val: "7 ราย" });
  assert.match(today, /จากที่ยังอยู่ใน ER 10 ราย<br>นับเฉพาะเคสที่มาถึงวันนี้/);

  // สัปดาห์ที่จบแล้วไม่มีคำว่าตอนนี้ จึงใช้เคสที่จำหน่ายแล้ว
  const week = await renderPage({ erLinkToday: await linkToday(bigLos, true), full: true, scope: "week" });
  assert.deepEqual(kpis(week.view)[0], { cls: "navy", name: "อยู่ใน ER เกิน 2 ชม.", val: "40 ราย" });
  assert.doesNotMatch(week.view, /ตอนนี้<\/span>|ยังค้างอยู่ไม่รวม/);
  assert.match(week.view, /เคส ER ทั้งสัปดาห์ \(NYFlow Link\)/);

  // โหมดปกติซ่อนจำนวนน้อย
  assert.equal(kpis(await renderEr({ erLinkToday: await linkToday() }))[0].val, "0–4 ราย");
});

test("สาเหตุที่อยู่เกิน 2 ชม. เรียงมากไปน้อย อื่น ๆ อยู่ท้าย และจำนวนที่ไม่ถึง 5 ไม่มีแถบหรือลำดับให้เดา", async () => {
  const over = { ...bigLos, ...reasons({ wait_doctor: 6, wait_bed: 11, wait_lab_xray: 3, other: 20 }) };
  const full = whyRows(await renderEr({ erLinkToday: await linkToday(over, true), full: true }));
  assert.deepEqual(full.map(x => x.val), ["11 ราย", "6 ราย", "3 ราย", "20 ราย"]);
  assert.match(full.at(-1).name, /อื่น ๆ/);
  assert.deepEqual(full.map(x => x.bar), [55, 30, 15, 100]);

  const masked = whyRows(await renderEr({ erLinkToday: await linkToday(over) }));
  assert.ok(masked.length >= 2 && masked.every(x => /^ราว \d+ ราย$/.test(x.val) || (x.val === "ซ่อน" && x.bar === 0)), JSON.stringify(masked));
  assert.ok(!masked.some(x => /แล็บ/.test(x.name)), "กลุ่มที่ไม่ถึง 5 ต้องไม่โผล่ในโหมดปกติ");
  assert.match(masked.at(-1).name, /อื่น ๆ/);

  const none = await renderEr({ erLinkToday: await linkToday() });
  assert.match(none, /ยังไม่มีสาเหตุใดถึง 5 ราย/);
  assert.equal(whyRows(none).length, 0);
  assert.doesNotMatch(await renderEr({ erLinkToday: await linkToday({ los: { ...sampleBody().los, over2h: 0, over4h: 0, le240: 18 }, ...reasons({}) }, true), full: true }), /class="why"/);
});

test("หน้า ER มีการ์ดเขียวใบเดียวทุกสถานะ ใช้ยอด Link เป็นหลัก และกลับไปใช้ HiWin เมื่อ Link ไม่มียอดให้ดู", async () => {
  const teal = html => kpis(html).filter(x => x.cls === "teal").map(x => x.name);
  for (const full of [false, true]) {
    const html = await renderEr({ erLinkToday: await linkToday({}, full), full });
    assert.deepEqual(teal(html), ["เคส ER วันนี้ (NYFlow Link)"]);
    assert.match(html, /ยอดหลักของหน้านี้/);
    assert.match(html, /เทียบกับ HiWin:<\/strong> ลงทะเบียน ER (ราว )?20 ครั้ง/);
    assert.match(html, /เลขไม่เท่ากันได้ เพราะ HiWin นับการลงทะเบียน/);
    assert.ok(!kpis(html).some(x => /ovstost|รับบริการ ER/.test(x.name)));
    // คำเตือนเรื่องเวลา HiWin ต้องอยู่ติดกับตารางเวลา HiWin ไม่ใช่เหนือยอดของ Link
    const at = [/ยอดหลักของหน้านี้/, /<div class="msg warn">เวลา ER อ้างอิง/, /เวลาใน ER จาก HiWin/].map(r => html.search(r));
    assert.ok(at[0] >= 0 && at[0] < at[1] && at[1] < at[2], String(at));
  }
  const empty = { counts: { total: 0, closed: 0, open: 0, bound: 0, pending_bind: 0 } };
  const few = { on: true, ok: true, rounded: true, purgedDays: 0, counts: { total: -3, closed: -3, open: -3, bound: -3 }, triage: {}, los: {}, byEsi: [], byDisposition: {}, delayReasons: [] };
  const states = { off: { on: false }, down: { on: true, ok: false }, none: { ...few, ...empty }, few, few1: { ...few, counts: { ...few.counts, total: -1 } }, missing: undefined };
  for (const [name, erLinkToday] of Object.entries(states)) {
    const html = await renderEr({ erLinkToday });
    assert.deepEqual(teal(html), ["รับบริการ ER (วันนี้)"], name);
    assert.doesNotMatch(html, /ยอดหลักของหน้านี้|เทียบกับ HiWin:/, name);
  }
  assert.match(await renderEr({ erLinkToday: few }), /ไม่ถึง 5 ราย หรือยังไม่มี.*จึงใช้ยอด HiWin ด้านล่างเป็นหลักไปก่อน/);
});

test("อยู่ไม่เกิน 4 ชม. เป็นสัดส่วนที่คิดจากยอดจริง และซ่อนหรือบอกเป็นขอบเขตเมื่อฝั่งใดน้อยกว่า 5", async () => {
  const los = (le240, over4h) => ({ ...bigLos.los, n: le240 + over4h, le240, over4h, over2h: over4h });
  const at = async (le240, over4h, full = false) => {
    const n = le240 + over4h, s = sampleBody(), time = n ? { med: 90, p25: 40, p75: 130, p80: 150 } : { med: null, p25: null, p75: null, p80: null };
    const raw = parseErLink(sampleBody({ counts: { total: n, closed: n, open: 0, bound: n, pending_bind: 0 }, triage: { ...s.triage, n: 0, med: null, p25: null, p75: null, p80: null, le5: 0, le10: 0, retro: 0 }, los: { ...los(le240, over4h), ...time, open_over2h: 0 },
      by_esi: { ...Object.fromEntries(Object.keys(s.by_esi).map(k => [k, s.by_esi["ESI-5"]])), unassigned: { n, los: { n, ...time } } },
      by_disposition: { ...Object.fromEntries(Object.keys(s.by_disposition).map(k => [k, 0])), discharge: n }, by_origin: { ...Object.fromEntries(Object.keys(s.by_origin).map(k => [k, 0])), walk_in: n }, ...reasons({}) }), DAY, DAY);
    assert.ok(raw, `${le240}/${over4h}`);
    return (full ? fullErLink(raw) : await maskErLink(raw, { round: true })).los.in4h;
  };
  assert.deepEqual(await at(40, 10, true), { pct: 80, bound: 0, hid: false });
  assert.deepEqual(await at(299, 1, true), { pct: 99, bound: 0, hid: false }, "ยังมีเคสที่เกิน ห้ามขึ้น 100%");
  assert.deepEqual(await at(0, 0, true), { pct: null, bound: 0, hid: false });
  assert.deepEqual(await at(40, 10), { pct: 80, bound: 2, hid: false });
  assert.equal((await at(5, 2)).hid, true, "กลุ่มเล็กต้องซ่อน");
  // เกิน 4 ชม. 0 ถึง 4 ราย ต้องตอบเหมือนกันทุกกรณี
  const few = await Promise.all([0, 1, 4].map(k => at(60 - k, k)));
  assert.ok(few.every(x => x.bound === 1 && x.pct < 100), JSON.stringify(few));
  assert.deepEqual(few[1], few[0]);
  assert.deepEqual(few[2], few[0]);

  const tile = html => kpis(html).find(x => x.name === "อยู่ไม่เกิน 4 ชม. (เป้า ER)").val;
  assert.equal(tile(await renderEr({ erLinkToday: await linkToday(bigLos, true), full: true })), "80%");
  assert.equal(tile(await renderEr({ erLinkToday: await linkToday(bigLos) })), "ราว 80%");
  const old = await linkToday(bigLos); delete old.los.in4h;
  assert.equal(tile(await renderEr({ erLinkToday: old })), "—");
});

test("เกณฑ์ 120 นาทีไม่อยู่ในส่วนของ ER ทุกหน้า แต่หน่วยอื่นยังมี", async () => {
  const erLinkToday = await linkToday();
  const er = await renderPage({ erLinkToday });
  assert.equal(er.goal, "เป้า ER: อยู่ไม่เกิน 4 ชม.");
  assert.doesNotMatch(er.view, /120|<i class="t"/);
  const flow = await renderPage({ erLinkToday, hash: "#flow/20100" });
  assert.equal(flow.goal, er.goal);
  assert.doesNotMatch(flow.view, /class="at"|<i class="t"/);
  assert.match((await renderPage({ erLinkToday, hash: "#flow/10100" })).goal, /120/);

  const opd = await renderPage({ erLinkToday, hash: "#opd" });
  assert.equal(opd.goal, "เกณฑ์ ≤120 นาที (ถึงรับยา)");
  assert.match(opd.view, /<i class="t"/);
  assert.match(opd.view, /เกณฑ์ 120 นาที/);

  const rowOf = (html, start, end) => { const i = html.indexOf(start); assert.ok(i >= 0, start); return html.slice(i, html.indexOf(end, i)); };
  const home = (await renderPage({ erLinkToday, hash: "#hosp" })).view;
  assert.doesNotMatch(rowOf(home, '<a href="#er">', "</tr>"), /<i class="t"/);
  assert.match(rowOf(home, '<a href="#opd">', "</tr>"), /<i class="t"/);
  assert.match(home, /เกณฑ์ 120 นาที \(ไม่ใช้กับ ER\)/);
  const tv = (await renderPage({ erLinkToday, hash: "#hosp", tv: true })).view;
  assert.doesNotMatch(rowOf(tv, '<span class="n">ฉุกเฉิน ER', "</div>"), /<i class="t"/);
  assert.match(rowOf(tv, '<span class="n">OPD', "</div>"), /<i class="t"/);
});

test("ตารางสูตร ER บอกสถานะตรงกับที่วัดได้จริง", async () => {
  const rows = html => Object.fromEntries([...html.slice(html.indexOf("แยกสูตรตัวชี้วัด ER")).matchAll(/<tr>.*?<strong>(.*?)<\/strong>.*?<\/tr>/gs)].map(m => [m[1], m[0]]));
  const on = await renderEr({ erLinkToday: await linkToday() }), a = rows(on), b = rows(await renderEr({ erLinkToday: { on: false } }));
  assert.match(a["ESI Time-to-Doctor"], /ยังวัดไม่ได้<\/span> ไม่มีเวลาที่แพทย์เริ่มตรวจ Link วัดได้เฉพาะลงทะเบียนถึงคัดกรอง/);
  assert.match(on, /<span>ลงทะเบียน HiWin → คัดกรอง \(Triage\)<\/span>/);
  assert.match(on, /คัดกรองก่อนลงทะเบียนนับเป็น 0 นาที/);
  assert.match(a["ED LOS"], /วัดจาก NYFlow Link/);
  assert.match(a["20-70-30 (K-Chart)"], /ยังไม่ได้วัด/);
  assert.match(a["20-70-30 (สธ. 2570)"], /ยังวัดไม่ได้/);
  assert.match(on, /ยังรอเจ้าของตัวชี้วัดยืนยัน/);
  assert.match(b["ED LOS"], /ยังวัดไม่ได้<\/span> ต้องเปิดใช้ NYFlow Link ก่อน/);
  assert.doesNotMatch(b["ESI Time-to-Doctor"], /Link/);
});
