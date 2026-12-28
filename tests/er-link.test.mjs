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

test("หน้า journey#er แสดงกล่อง NYFlow Link แยกจาก HiWin ทั้งโหมดปกติ โหมดเลขเต็ม และเมื่ออ่านไม่ได้", async () => {
  const code = readFileSync(new URL("../nyflow-insight/app/public/journey.js", import.meta.url), "utf8");
  const st = med => ({ med, p25: med, p75: med, iqr: 0, p80: med });
  const pct = v => ({ pct: v, bound: 0, hid: false });
  const erClin = {
    id: "20100", label: "ฉุกเฉิน ER", n: 20, erRetrospective: true,
    overall: { regToHx: st(10), hxToDr: st(50), regToDr: st(60), regToRx: st(70), dxAtToDr: st(5), hxCov: pct(99), drCov: pct(99), rx120: { ...pct(60), over: 8 } },
    bottlenecks: { labDeltaHx: 0, postLabMed: 5, postLabP80: 9, peakHour: 10, peakN: 5 },
    flow: { total: 20, rxTotal: 15, routes: { no_dx: 20, lab_only: 0, xr_only: 0, lab_xr: 0 }, rxByRoute: { no_dx: 15, lab_only: 0, xr_only: 0, lab_xr: 0 }, outcomes: { home: 16, admit: 2, refer: 2 } },
    routes: [], bands: [], lab: { total: 5, cov: pct(99), zeroToFour: pct(10), geFive: st(20) }, xr: { total: 5, cov: pct(99), stats: st(20) },
    heatmap: Array.from({ length: 24 }, (_, h) => ({ h, n: h === 10 ? 5 : 0, regToRx: st(70) })),
  };
  const makeRep = (full = false) => ({ from: DAY, until: DAY, full, rounded: !full, capabilities: { hasTimeCols: true }, clinics: [{ id: "all", label: "ทุกหน่วย", n: 20 }, erClin] });

  async function renderEr({ erLinkToday, full = false }) {
    const els = {};
    const el = () => ({ innerHTML: "", textContent: "", className: "", setAttribute() {}, addEventListener() {}, querySelectorAll: () => [] });
    const document = { getElementById: id => (els[id] ||= el()), querySelectorAll: () => [], body: { classList: { contains: () => false, toggle() {} } } };
    const nyflowFull = full ? { isActive: () => true, syncSession() {}, syncAvailable() {}, onChange() {}, ready: Promise.resolve() } : undefined;
    const ok = v => ({ ok: true, json: async () => v });
    const fetch = async u => {
      if (u === "/api/full/journey") return ok({ status: {}, today: makeRep(true), week: makeRep(true), erLink: { today: erLinkToday, week: erLinkToday }, full: { user: "nyflow", via: "view_user" } });
      if (u === "/api/journey") return ok({ status: {}, today: makeRep(false), week: makeRep(false), erLink: { today: erLinkToday, week: erLinkToday } });
      return ok({ scan: { state: "off", rooms: [], receive: null, days: [] } });
    };
    vm.runInNewContext(code, { document, fetch, location: { hash: "#er" }, history: { replaceState() {} }, window: { addEventListener() {}, nyflowFull }, setInterval() {}, console });
    await new Promise(r => setTimeout(r, 10));
    return els.view.innerHTML;
  }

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
