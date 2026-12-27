// ทดสอบโหมดเลขเต็ม (สิทธิ์รายบุคคล, บันทึกประวัติ, แยกจากจอรวม/ส่งออก) และแก้จุดเสี่ยงทั้ง 3 กลุ่มของ Datum (ข้อมูลสมมติทั้งหมด)
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { createFullAuth } from "../nyflow-insight/app/full.mjs";
import { createPeriodStore, parsePeriod, PeriodError } from "../nyflow-insight/app/period.mjs";
import { scanPeriodView } from "../nyflow-insight/app/scan.mjs";
import { addDays, assertAggregate, buildReport, buildReportWithFull, wordsFor } from "../nyflow-insight/app/report.mjs";
import { aggregateJourney, aggregateJourneyFull, buildJourneyWithFull, classifyDiff, JOURNEY_WORDS, rowToMetrics, statsOfExact } from "../nyflow-insight/app/journey.mjs";
import { createOrigin, originOf } from "../nyflow-insight/app/origin.mjs";

const WARDS = [{ code: "02", label: "Ward1", beds: 40 }, { code: "03", label: "Ward2", beds: 40 }];
const WORDS = new Set([...wordsFor(WARDS), ...JOURNEY_WORDS]);

test("createFullAuth: ปิดเป็นค่าเริ่มต้น, ตรวจความแข็งแรงรหัส, ล็อกเฉพาะผู้ใช้ที่ใส่ผิด และบันทึกประวัติแบบ 0600", () => {
  assert.equal(createFullAuth({ usersEnv: "", viewPassword: "sharedpassword12" }).on, false);
  assert.throws(() => createFullAuth({ usersEnv: "a:short", viewPassword: "sharedpassword12" }));
  assert.throws(() => createFullAuth({ usersEnv: "dir:sharedpassword12", viewPassword: "sharedpassword12" }));
  assert.throws(() => createFullAuth({ usersEnv: "dir:PassWord123456,dir:OtherPass12345" }));
  assert.throws(() => createFullAuth({ usersEnv: "dir:SamePass123456,er:SamePass123456" }));
  assert.throws(() => createFullAuth({ usersEnv: "dir:PassWord123456", ttlMinutes: 90 }));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nyfull-"));
  const auditFile = path.join(dir, "full-audit.jsonl");
  let clock = 1_700_000_000_000;
  const logs = [];
  const auth = createFullAuth({
    usersEnv: "director:DirectorPass#2026,erhead:ErHeadPass#2026",
    ttlMinutes: 15,
    viewPassword: "ViewSharedPass#2026",
    auditFile,
    now: () => clock,
    log: (ev, ex) => logs.push({ ev, ...ex }),
  });

  // ใส่ผิด 5 ครั้ง ล็อกเฉพาะ director แต่ erhead ยังเข้าได้
  for (let i = 0; i < 5; i++) assert.equal(auth.login("director", "WrongPassword123").status, 401);
  assert.equal(auth.login("director", "DirectorPass#2026").status, 429);
  const okEr = auth.login("erhead", "ErHeadPass#2026", { secure: true });
  assert.equal(okEr.ok, true);
  assert.match(okEr.cookie, /HttpOnly/);
  assert.match(okEr.cookie, /SameSite=Strict/);
  assert.match(okEr.cookie, /Secure/);

  // ตรวจเซสชัน, บันทึกการดู, หมดอายุ และออกจากระบบ
  const cookieHeader = okEr.cookie.split(";")[0];
  const sess = auth.sessionOf(cookieHeader);
  assert.equal(sess.user, "erhead");
  auth.auditView(sess, "data");
  auth.auditView(sess, "journey");

  // ครบ 15 นาทีต้องหมดอายุอัตโนมัติ
  clock += 15 * 60 * 1000 + 1;
  assert.equal(auth.sessionOf(cookieHeader), null);

  // พ้น 1 นาทีแล้ว director ล็อกอินได้ และ logout ลบเซสชันทันที
  const okDir = auth.login("director", "DirectorPass#2026", { secure: false });
  assert.equal(okDir.ok, true);
  assert.doesNotMatch(okDir.cookie, /Secure/);
  const dirCookie = okDir.cookie.split(";")[0];
  assert.equal(auth.sessionOf(dirCookie).user, "director");
  auth.logout(dirCookie);
  assert.equal(auth.sessionOf(dirCookie), null);

  // ไฟล์ประวัติสิทธิ์ 0600 และห้ามมีรหัสผ่านหลุด
  const rawAudit = fs.readFileSync(auditFile, "utf8");
  assert.equal(fs.statSync(auditFile).mode & 0o777, 0o600);
  assert.doesNotMatch(rawAudit, /DirectorPass|ErHeadPass|WrongPassword/);
  const events = rawAudit.trim().split("\n").map(l => JSON.parse(l));
  assert.ok(events.some(e => e.user === "director" && e.event === "login_locked"));
  assert.ok(events.some(e => e.user === "erhead" && e.event === "view" && e.scope === "journey"));
  assert.ok(events.some(e => e.user === "director" && e.event === "logout"));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("report.mjs: เตือนช่วงไม่มีเคส, กันดัชนีวันหลุด -1, เตือน within เกินยอด และสร้างชุดเลขเต็มจากคิวรีรอบเดียว", async () => {
  // 1) ช่วงไม่มีเคส: empty = true
  const zeroQ = async sql => /JOIN (lbbk|xryrqt|xryrgt|prsc |rcpt)|dtdx/.test(sql) ? [{ v: 0, r: 0, t: 0 }] : [];
  const emptyRes = await buildReportWithFull(zeroQ, "2026-12-23", "2026-12-24", WARDS);
  assert.equal(emptyRes.masked.empty, true);
  assert.equal(emptyRes.full.empty, true);
  assert.equal(emptyRes.full.clin[0].n, 0);
  assertAggregate(emptyRes.masked, WORDS);
  assertAggregate(emptyRes.full, WORDS);

  // 2) วันที่จากฐานหลุดนอกช่วง (timezone mismatch): ห้ามเขียน day[-1] และ balanced ต้องเป็น false
  const skipped = [];
  const badDayQ = async sql => {
    if (/HOUR\(/.test(sql)) return [{ d: "2026-12-22", h: 9, c: "10100", n: 3 }, { d: "2026-12-23", h: 9, c: "10100", n: 2 }];
    if (/THEN 'OPD'/.test(sql)) return [{ g: "OPD", s: 1, n: 2 }];
    if (/oapp/.test(sql)) return [{ d: "2026-12-23", a: 1, n: 2 }];
    if (/JOIN (lbbk|xryrqt|xryrgt|prsc |rcpt)|dtdx/.test(sql)) return [{ v: 0, r: 0, t: 0 }];
    return [];
  };
  const badDay = await buildReportWithFull(badDayQ, "2026-12-23", "2026-12-24", WARDS, k => skipped.push(k));
  assert.equal(badDay.masked.balanced, false);
  assert.equal(badDay.full.balanced, false);
  assert.ok(skipped.includes("day_range"));
  assert.equal(Object.hasOwn(badDay.full.clin[0].day, "-1"), false);
  assert.equal(badDay.full.clin[0].n, 2);

  // 3) within overflow (ส่วนย่อยเกินยอดรวมเพราะดึงคนละจังหวะ): ต้องแจ้งเตือนและ balanced = false
  const skipOverflow = [];
  const overflowQ = async sql => {
    if (/HOUR\(/.test(sql)) return [{ d: "2026-12-23", h: 8, c: "10100", n: 3 }];
    if (/THEN 'OPD'/.test(sql)) return [{ g: "OPD", s: 1, n: 3 }];
    if (/oapp/.test(sql)) return [{ d: "2026-12-23", a: 1, n: 3 }];
    if (/JOIN lbbk/.test(sql)) return [{ v: 5, r: 5, t: 5 }]; // 5 > all.n (3)
    if (/JOIN (xryrqt|xryrgt|prsc |rcpt)|dtdx/.test(sql)) return [{ v: 0, r: 0, t: 0 }];
    return [];
  };
  const ov = await buildReportWithFull(overflowQ, "2026-12-23", "2026-12-24", WARDS, k => skipOverflow.push(k));
  assert.equal(ov.masked.balanced, false);
  assert.ok(skipOverflow.includes("within_overflow"));

  // 4) กลุ่มเล็ก 1-4: masked ซ่อน, full แสดงเลขจริงและผ่าน Zero-PII gate
  const smallQ = async sql => {
    if (/HOUR\(/.test(sql)) return [{ d: "2026-12-23", h: 8, c: "10100", n: 3 }, { d: "2026-12-23", h: 9, c: "20100", n: 2 }];
    if (/THEN 'OPD'/.test(sql)) return [{ g: "OPD", s: 1, n: 3 }, { g: "ER", s: 1, n: 2 }];
    if (/oapp/.test(sql)) return [{ d: "2026-12-23", a: 1, n: 5 }];
    if (/optriage/.test(sql)) return [{ lv: "2", b: 0, n: 2 }];
    if (/JOIN (lbbk|xryrqt|xryrgt|prsc |rcpt)|dtdx/.test(sql)) return [{ v: 0, r: 0, t: 0 }];
    return [];
  };
  const pair = await buildReportWithFull(smallQ, "2026-12-23", "2026-12-24", WARDS);
  assert.equal(pair.masked.clin.find(c => c.id === "10100").n, -1);
  assert.equal(pair.masked.clin.find(c => c.id === "20100").n, -1);
  assert.equal(pair.full.clin.find(c => c.id === "10100").n, 3);
  assert.equal(pair.full.clin.find(c => c.id === "20100").n, 2);
  assert.equal(pair.full.er.find(r => r[0] === "1-2")[1], 2);
  assert.equal(pair.full.full, true);
  assertAggregate(pair.full, WORDS);
});

test("journey.mjs: จับคู่วันเวลาใบแล็บ, แยกสาเหตุ null, โหมดเลขเต็มแสดงกลุ่มเล็กพร้อมธง few และไม่ปนกับจอรวม", async () => {
  // จับคู่วันเวลาใบแล็บจากคู่ YYYY-MM-DD HHMM (ข้ามเที่ยงคืนได้ถูกต้องและไม่เพี้ยนจาก '930' > '1030')
  const m = rowToMetrics({
    vstdttm: "2026-12-23 23:30", cln: "20100", ovstost: 1,
    nrxtime: 2335, drxtime: 25,
    has_lab: 1,
    lab_srv_dt: "2026-12-23 2340",
    lab_approve_dt: "2026-12-24 0015",
    has_xr: 1, xr_rqttime: 2335, xr_xrytime: 2338,
    rx_prtdttm: "2026-12-24 0030",
  });
  assert.equal(m.labMin, 35);
  assert.equal(m.xrMin, 3);
  assert.equal(m.reasons.lab, "ok");

  // แยกสาเหตุ null: missing, negative, overMax
  assert.deepEqual(classifyDiff("2026-12-23", 500, "2026-12-23", null), { val: null, reason: "missing" });
  assert.deepEqual(classifyDiff("2026-12-23", 600, "2026-12-23", 590), { val: null, reason: "negative" });
  assert.deepEqual(classifyDiff("2026-12-23", 480, "2026-12-23", 1020), { val: null, reason: "overMax" });

  // statsOfExact แสดงได้แม้ n = 1..4 และติด few เมื่อ n < 10
  assert.deepEqual(statsOfExact([12, 20, 40]), { n: 3, med: 20, p25: 16, p75: 30, iqr: 14, p80: 32, few: true });
  assert.equal(statsOfExact([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]).few, false);

  // ทดสอบข้อมูลกลุ่มเล็ก: OPD 3 ราย (มีทั้ง missing, negative, overMax) + ทันตกรรม 2 ราย
  const rows = [
    { vstdttm: "2026-12-23 08:00", cln: "10100", ovstost: 1, nrxtime: 815, drxtime: 845, has_lab: 1, lab_srv_dt: "2026-12-23 0820", lab_approve_dt: "2026-12-23 0840", has_xr: 1, xr_rqttime: 820, xr_xrytime: 823, rx_prtdttm: "2026-12-23 08:50" },
    { vstdttm: "2026-12-23 08:10", cln: "10100", ovstost: 1, nrxtime: 805, drxtime: 1700, has_lab: 0, has_xr: 0, rx_prtdttm: "2026-12-23 09:10" }, // nrx ติดลบ, drx > 8 ชม.
    { vstdttm: "2026-12-23 08:20", cln: "10100", ovstost: 1, nrxtime: null, drxtime: null, has_lab: 0, has_xr: 0, rx_prtdttm: null }, // missing
    { vstdttm: "2026-12-23 10:00", cln: "40100", ovstost: 1, nrxtime: 1010, drxtime: 1030, has_lab: 0, has_xr: 0, rx_prtdttm: "2026-12-23 10:40" },
    { vstdttm: "2026-12-23 10:15", cln: "40100", ovstost: 1, nrxtime: 1020, drxtime: 1045, has_lab: 0, has_xr: 0, rx_prtdttm: "2026-12-23 10:55" },
  ];

  // ตรวจ buildJourneyWithFull: SQL ถูกเรียกครั้งเดียว และชุด masked ตรงกับ aggregateJourney เดิมทุกช่อง
  let sqlCalls = 0, lastSql = "";
  const pair = await buildJourneyWithFull(async sql => { sqlCalls++; lastSql = sql; return rows; }, "2026-12-23", "2026-12-24");
  assert.equal(sqlCalls, 1);
  assert.match(lastSql, /LPAD/, "SQL ต้องเติมศูนย์นำหน้าเพื่อเรียงเวลาเป็นตัวเลข");
  assert.match(lastSql, /lab_approve_dt/, "SQL ต้องจับคู่วันกับเวลาจากใบแล็บเดียวกัน");

  const maskedDirect = await aggregateJourney(rows, { from: "2026-12-23", until: "2026-12-23", capabilities: { hasTimeCols: true, hasLabDates: true, hasXrReq: true } });
  assert.deepEqual(pair.masked, maskedDirect);
  assertAggregate(pair.full, WORDS);

  const opdFull = pair.full.clinics.find(c => c.id === "10100");
  assert.equal(opdFull.n, 3);
  assert.equal(opdFull.few, true);
  assert.equal(opdFull.bottlenecks.peakHour, 8);
  assert.equal(opdFull.bottlenecks.peakN, 3);
  assert.equal(opdFull.bottlenecks.peakFew, true);
  assert.equal(opdFull.overall.regToRx.n, 2);
  assert.equal(opdFull.overall.regToRx.few, true);
  assert.equal(opdFull.overall.regToRx.med, 55);
  assert.equal(opdFull.xr.zeroToFour.pct, 100);
  assert.deepEqual(opdFull.quality.regToHx, { ok: 1, missing: 1, negative: 1, overMax: 0 });
  assert.deepEqual(opdFull.quality.regToDr, { ok: 1, missing: 1, negative: 0, overMax: 1 });

  // คลินิกย่อย (< 10 ราย): ในโหมดเต็มต้องมีเวลาและติดธง few
  const dent = pair.full.clinics.find(c => c.id === "other").parts.find(p => p.id === "40100");
  assert.equal(dent.n, 2);
  assert.equal(dent.few, true);
  assert.equal(dent.regToRx.med, 40);
  assert.equal(dent.regToRx.few, true);

  // จอรวมต้องยังซ่อนกลุ่มเล็ก 1-4 เหมือนเดิม
  assert.equal(pair.masked.clinics.find(c => c.id === "10100").n, -1);
});

test("origin.mjs: view() ยังซ่อน/ปัด แต่ viewFull() คืนเลขจริงเฉพาะโหมดเลขเต็ม", async () => {
  const day = "2026-12-25", key = "k".repeat(40);
  const o = createOrigin({
    key, mode: "round5", now: () => day + " 10:00", log() {}, every: 5,
    get: async () => ({ ok: true, status: 200, json: async () => ({ date: day, by_origin: { opd: 3, unspecified: 2 } }) }),
  });
  await o.refresh();
  assert.equal(o.view().opd, -3);
  assert.equal(o.viewFull().opd, 3);
  assert.equal(o.viewFull().unspecified, 2);
  assert.deepEqual(originOf({ date: day, by_origin: { opd: 3, unspecified: 2 } }, day, "exact"), { opd: -1, unspecified: -1 });
});

test("หน้า Journey โหมดเลขเต็ม: แสดงเลขจริง + ป้ายข้อมูลน้อย แต่ส่งออก CSV/PDF ใช้ชุดปกปิดเสมอ", async () => {
  const read = f => fs.readFileSync(new URL(`../nyflow-insight/app/public/${f}`, import.meta.url), "utf8");
  const [reportJs, compareJs, journeyJs] = ["report.js", "compare.js", "journey.js"].map(read);
  const text = h => h.replace(/<[^>]*>/g, " ").replace(/&lt;/g, "<").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n)).replace(/\s+/g, " ");

  const rows = [
    { vstdttm: "2026-12-16 08:00", cln: "10100", ovstost: 1, nrxtime: 810, drxtime: 840, has_lab: 0, has_xr: 0, rx_prtdttm: "2026-12-16 08:50" },
    { vstdttm: "2026-12-16 08:15", cln: "10100", ovstost: 1, nrxtime: 825, drxtime: 855, has_lab: 0, has_xr: 0, rx_prtdttm: "2026-12-16 09:05" },
    { vstdttm: "2026-12-16 08:30", cln: "10100", ovstost: 1, nrxtime: 840, drxtime: 910, has_lab: 0, has_xr: 0, rx_prtdttm: "2026-12-16 09:20" },
    { vstdttm: "2026-12-16 09:00", cln: "c0100", ovstost: 1, nrxtime: 910, drxtime: 940, has_lab: 0, has_xr: 0, rx_prtdttm: "2026-12-16 09:50" },
    { vstdttm: "2026-12-16 09:10", cln: "c0100", ovstost: 1, nrxtime: 920, drxtime: 950, has_lab: 0, has_xr: 0, rx_prtdttm: "2026-12-16 10:00" },
    { vstdttm: "2026-12-16 10:00", cln: "40100", ovstost: 1, nrxtime: 1010, drxtime: 1030, has_lab: 0, has_xr: 0, rx_prtdttm: "2026-12-16 10:40" },
  ];
  const caps = { hasTimeCols: true, hasLabDates: true, hasXrReq: true };
  const pubWeek = await aggregateJourney(rows, { from: "2026-12-14", until: "2026-12-20", capabilities: caps });
  const fullWeek = aggregateJourneyFull(rows, { from: "2026-12-14", until: "2026-12-20", capabilities: caps });

  const openHash = async hash => {
    const els = {}, saved = [], docs = [], clicks = [], loc = { hash };
    const el = () => ({ clientWidth: 900, dataset: {}, style: {}, on: {}, html: "", attr: {}, classList: { toggle() {}, add() {}, remove() {}, contains: () => false }, setAttribute(k, v) { this.attr[k] = v; }, addEventListener(k, f) { this.on[k] = f; }, querySelector: () => null, querySelectorAll: () => [], focus() {}, append() {}, remove() {},
      get innerHTML() { return this.html; }, set innerHTML(v) { this.html = String(v); }, click() { if (this.download) saved.push({ name: this.download, blob: blobs.get(this.href) }); } });
    const blobs = new Map(), view = els.view = el(), body = { ...el(), append(...x) { docs.push(...x); } };
    const document = { title: "NYFlow", body, createElement: el, querySelectorAll: () => [], addEventListener: (k, f) => { if (k === "click") clicks.push(f); }, getElementById: i => i === "report" || i === "reportPage" ? null : els[i] ||= el() };
    let printed = null;
    const window = { addEventListener() {}, removeEventListener() {}, print() { printed = docs.find(x => x.id === "report")?.innerHTML || ""; },
      nyflowFull: { isActive: () => true, user: () => "director", ready: Promise.resolve(), onChange() {}, syncSession() {}, syncAvailable() {}, expire() {} } };
    const REPORT = { version: "1.2.0-test", sample: false };
    const fetch = async u => ({
      ok: true,
      json: async () => u === "/api/full/journey"
        ? { status: { fetchedAt: "2026-12-23 11:05" }, today: fullWeek, week: fullWeek, weekAt: "2026-12-21 06:05", report: REPORT, full: { user: "director", remainingMs: 600000 } }
        : u === "/api/journey"
          ? { status: { fetchedAt: "2026-12-23 11:05" }, today: pubWeek, week: pubWeek, weekAt: "2026-12-21 06:05", report: REPORT }
          : { scan: { state: "off", rooms: [], receive: null, days: [] } },
    });
    const URLx = Object.assign(class extends URL {}, { createObjectURL: b => { const k = `blob:${blobs.size}`; blobs.set(k, b); return k; }, revokeObjectURL() {} });
    const ctx = vm.createContext({ document, window, fetch, location: loc, history: { replaceState() {} }, localStorage: { getItem: () => "[]", setItem() {} }, URLSearchParams, URL: URLx, Blob, Intl, setTimeout: () => 0, clearTimeout() {}, setInterval() {}, console });
    for (const c of [reportJs, compareJs, journeyJs]) vm.runInContext(c, ctx);
    await new Promise(r => setTimeout(r, 20));
    els.tWeek.on.click();
    return { view, saved, clicks, getPrinted: () => printed };
  };

  const hosp = await openHash("#hosp");
  // หน้าจอในโหมดเลขเต็มต้องเห็น 3 ครั้งของ OPD และ 2 ครั้งของ NCD พร้อมแบนเนอร์ผู้มีสิทธิ์
  const screenText = text(hosp.view.innerHTML);
  assert.match(screenText, /โหมดเลขเต็ม \(ผู้มีสิทธิ์: director\)/);
  assert.match(screenText, /3 ครั้ง/);
  assert.match(screenText, /2 ครั้ง/);
  assert.match(screenText, /ไฟล์ส่งออกยังเป็นแบบปกปิดเสมอ/);

  // ส่งออก CSV ขณะอยู่ในโหมดเลขเต็ม: ต้องได้เลขปกปิด (<5) ห้ามมี 3 หรือ 2 ของกลุ่มเล็ก!
  for (const f of hosp.clicks) f({ target: { closest: q => q.includes("data-rep") ? { dataset: { rep: "csv" } } : null } });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(hosp.saved.length, 1);
  const csvTxt = Buffer.from(await hosp.saved[0].blob.arrayBuffer()).toString("utf8");
  assert.match(csvTxt, /"OPD ทั่วไป","ทั้งหมด","รับบริการ","","ครั้ง","<5"/);
  assert.match(csvTxt, /"คลินิกพิเศษ NCD","ทั้งหมด","รับบริการ","","ครั้ง","<5"/);
  assert.doesNotMatch(csvTxt, /"OPD ทั่วไป","ทั้งหมด","รับบริการ",3,/);
  assert.doesNotMatch(csvTxt, /"คลินิกพิเศษ NCD","ทั้งหมด","รับบริการ",2,/);

  // ส่งออก PDF ขณะอยู่ในโหมดเลขเต็ม: ห้ามมี 3 ครั้ง หรือ 2 ครั้ง
  for (const f of hosp.clicks) f({ target: { closest: q => q.includes("data-rep") ? { dataset: { rep: "pdf" } } : null } });
  await new Promise(r => setTimeout(r, 20));
  const pdfTxt = text(hosp.getPrinted());
  assert.match(pdfTxt, /<5 ครั้ง/);
  assert.doesNotMatch(pdfTxt, /(?<!\d)(3|2) ครั้ง/);

  // ตรวจ #flow/10100 (peakFew), #flow/other (คลินิกย่อย n<10 แสดงเวลาพร้อมป้ายข้อมูลน้อย) และ #audit (แยกสาเหตุ null)
  const flowOpd = text((await openHash("#flow/10100")).view.innerHTML);
  assert.match(flowOpd, /ข้อมูลน้อย \(<5\)/);
  const flowOther = text((await openHash("#flow/other")).view.innerHTML);
  assert.match(flowOther, /ทันตกรรม/);
  assert.match(flowOther, /40 นาที/);
  assert.match(flowOther, /ข้อมูลน้อย/);
  const auditTxt = text((await openHash("#audit")).view.innerHTML);
  assert.match(auditTxt, /แยกสาเหตุที่ไม่มีเวลาตรวจ \(โหมดเลขเต็ม\)/);
  assert.match(auditTxt, /เอกซเรย์ไม่ถึง 5 นาที/);
});

test("หน้า Journey โหมดสิทธิ์พื้นฐาน (SQL_BASE) และช่วงว่าง: เปลี่ยนป้ายเวลาและแจ้งช่วงไม่มีเคส", async () => {
  const journeyJs = fs.readFileSync(new URL("../nyflow-insight/app/public/journey.js", import.meta.url), "utf8");
  const baseEmpty = aggregateJourneyFull([], { from: "2026-12-23", until: "2026-12-23", capabilities: { hasTimeCols: false, hasLabDates: false, hasXrReq: false } });
  const els = {}, el = () => ({ innerHTML: "", textContent: "", className: "", on: {}, setAttribute() {}, addEventListener(k, f) { this.on[k] = f; }, querySelectorAll: () => [] });
  const document = { getElementById: i => els[i] ||= el(), querySelectorAll: () => [], body: { classList: { contains: () => false, toggle() {} } } };
  const fetch = async u => ({ ok: true, json: async () => u === "/api/journey" ? { status: {}, today: baseEmpty, week: baseEmpty } : { scan: { state: "off", rooms: [], receive: null, days: [] } } });
  vm.runInNewContext(journeyJs, { document, fetch, location: { hash: "#opd" }, history: { replaceState() {} }, window: { addEventListener() {} }, setInterval() {}, console });
  await new Promise(r => setTimeout(r, 20));
  assert.match(els.view.innerHTML, /ช่วงนี้ไม่มีรายการลงทะเบียน \(0 ครั้ง\)/);
  assert.match(els.view.innerHTML, /ถึงบันทึกแรก \(โหมดสิทธิ์พื้นฐาน\)/);
});

test("createFullAuth(allowViewUser): ให้สิทธิ์บัญชี nyflow เดิมเห็นเลขเต็มทันที พร้อมบันทึกประวัติและยังคงให้เซสชันรายคนมาก่อน", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nyfull-view-"));
  const auditFile = path.join(dir, "full-audit.jsonl");
  const auth = createFullAuth({ usersEnv: "", allowViewUser: "true", viewPassword: "ViewSharedPass#2026", auditFile });
  assert.equal(auth.on, true);
  assert.equal(auth.allowViewUser, true);
  assert.equal(auth.hasUsers, false);
  const a = auth.authorize("");
  assert.equal(a.user, "nyflow");
  assert.equal(a.via, "view_user");
  auth.auditView(a, "period_data:2026-12");
  const lines = fs.readFileSync(auditFile, "utf8").trim().split("\n").map(l => JSON.parse(l));
  assert.equal(lines[0].user, "nyflow");
  assert.equal(lines[0].scope, "period_data:2026-12");

  // เมื่อเปิดทั้งสองแบบ เซสชันรายบุคคลต้องมาก่อน
  const both = createFullAuth({ usersEnv: "director:DirectorPass#2026", allowViewUser: true, viewPassword: "ViewSharedPass#2026" });
  const r = both.login("director", "DirectorPass#2026");
  assert.equal(both.authorize(r.cookie.split(";")[0]).user, "director");
  assert.equal(both.authorize(r.cookie.split(";")[0]).via, "session");
  assert.equal(both.authorize("").user, "nyflow");
  assert.equal(both.authorize("").via, "view_user");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("period.mjs + scanPeriodView: ตรวจวัน/เดือน, แคชในแรม, single-flight, จำกัดคำขอพร้อมกัน และกรองสแกนตามช่วง", async () => {
  const sp = s => new URLSearchParams(s);
  const today = "2026-12-25";

  // รายวันปกติ & วันนี้
  assert.deepEqual(parsePeriod(sp("date=2026-12-24"), today), {
    kind: "day", key: "day:2026-12-24", label: "2026-12-24",
    from: "2026-12-24", to: "2026-12-25", until: "2026-12-24", includesToday: false, partial: false,
  });
  assert.equal(parsePeriod(sp("date=2026-12-25"), today).includesToday, true);

  // รายเดือน: เดือนก่อน (จบเดือน), ปีอธิกสุรทิน ก.พ. 2024 (29 วัน), และเดือนปัจจุบัน (ยังไม่จบเดือน)
  assert.deepEqual(parsePeriod(sp("month=2026-11"), today), {
    kind: "month", key: "month:2026-11", label: "2026-11",
    from: "2026-11-01", to: "2026-12-01", until: "2026-11-30", includesToday: false, partial: false,
  });
  assert.equal(parsePeriod(sp("month=2024-02"), today).until, "2024-02-29");
  const curM = parsePeriod(sp("month=2026-12"), today);
  assert.equal(curM.from, "2026-12-01");
  assert.equal(curM.until, "2026-12-25");
  assert.equal(curM.includesToday, true);
  assert.equal(curM.partial, true);
  // เดือนจบเมื่อเช้าวันที่ 1: วันสุดท้ายของเดือนและก่อน 06:00 ของวันที่ 1 ยังนับว่าไม่จบ
  assert.equal(parsePeriod(sp("month=2026-12"), "2026-12-31").partial, true);
  assert.equal(parsePeriod(sp("month=2026-12"), "2027-01-01", "2026-12-31").partial, true);
  assert.equal(parsePeriod(sp("month=2026-12"), "2027-01-01", "2027-01-01").partial, false);
  assert.equal(parsePeriod(sp("month=2026-11"), "2027-01-01", "2026-12-31").partial, false);

  // ปฏิเสธค่าผิดรูป/อนาคต/เก่าเกิน/ส่งทั้งคู่
  for (const bad of ["", "date=2026-02-30", "date=2026-12-26", "date=2019-12-31", "month=2027-01", "month=2026-13", "date=2026-12-24&month=2026-12"]) {
    assert.throws(() => parsePeriod(sp(bad), today), PeriodError, `should reject ${bad}`);
  }

  // ทดสอบแคช, single-flight, concurrency limit และความแยกขาดระหว่าง masked กับ full
  let calls = 0, release;
  const smallQ = async sql => {
    if (/HOUR\(/.test(sql)) return [{ d: "2026-12-24", h: 8, c: "10100", n: 3 }, { d: "2026-12-24", h: 9, c: "20100", n: 2 }];
    if (/THEN 'OPD'/.test(sql)) return [{ g: "OPD", s: 1, n: 3 }, { g: "ER", s: 1, n: 2 }];
    if (/oapp/.test(sql)) return [{ d: "2026-12-24", a: 1, n: 5 }];
    if (/optriage/.test(sql)) return [{ lv: "2", b: 0, n: 2 }];
    if (/JOIN (lbbk|xryrqt|xryrgt|prsc |rcpt)|dtdx/.test(sql)) return [{ v: 0, r: 0, t: 0 }];
    return [];
  };
  const store = createPeriodStore({
    mode: "round5",
    words: WORDS,
    queryReport: async period => {
      calls++;
      if (calls === 1) await new Promise(r => { release = r; });
      const pair = await buildReportWithFull(smallQ, period.from, period.to, WARDS);
      return { ...pair, fetchedAt: "2026-12-25 14:00" };
    },
    queryJourney: async (period, repMasked, merge) => {
      const pair = await buildJourneyWithFull(async () => [
        { vstdttm: "2026-12-24 08:00", cln: "10100", ovstost: 1, nrxtime: 810, drxtime: 840, has_lab: 0, has_xr: 0, rx_prtdttm: "2026-12-24 08:50" },
        { vstdttm: "2026-12-24 08:15", cln: "10100", ovstost: 1, nrxtime: 825, drxtime: 855, has_lab: 0, has_xr: 0, rx_prtdttm: "2026-12-24 09:05" },
        { vstdttm: "2026-12-24 08:30", cln: "10100", ovstost: 1, nrxtime: 840, drxtime: 910, has_lab: 0, has_xr: 0, rx_prtdttm: "2026-12-24 09:20" },
      ], period.from, period.to, () => {}, repMasked, merge);
      return { ...pair, fetchedAt: "2026-12-25 14:00" };
    },
  });

  const p24 = parsePeriod(sp("date=2026-12-24"), today);
  const p23 = parsePeriod(sp("date=2026-12-23"), today);
  const f1 = store.getReportPair(p24);
  const f2 = store.getReportPair(p24); // single-flight: แชร์คำขอเดียวกัน
  await assert.rejects(() => store.getReportPair(p23), e => e instanceof PeriodError && e.status === 503);
  release();
  const [r1, r2] = await Promise.all([f1, f2]);
  assert.equal(calls, 1);
  assert.equal(r1, r2);
  // masked ปัดกลุ่มเล็กเป็น -3 ส่วน full เห็นเลขตรง 3 และ 2
  assert.equal(r1.masked.clin.find(c => c.id === "10100").n, -3);
  assert.equal(r1.full.clin.find(c => c.id === "10100").n, 3);
  assert.equal(r1.full.clin.find(c => c.id === "20100").n, 2);

  // เรียกซ้ำได้จากแคชทันที
  await store.getReportPair(p24);
  assert.equal(calls, 1);

  // Journey ช่วงกำหนดเอง
  const jp = await store.getJourneyPair(p24);
  assert.equal(jp.masked.clinics.find(c => c.id === "10100").n, -3);
  assert.equal(jp.full.clinics.find(c => c.id === "10100").n, 3);

  // เดือนที่ยังไม่จบ: เปิดสองเวลาแล้วลบกันไม่ได้เพราะปัดทั้งหน้า ส่วนเดือนที่จบแล้วและโหมดเลขเต็มยังตรงทุกตัว
  const merges = [], monthStore = mode => createPeriodStore({
    mode, words: WORDS,
    queryReport: async p => ({ ...await buildReportWithFull(async sql => /HOUR\(/.test(sql) ? [{ d: p.from, h: 8, c: "10100", n: 203 }, { d: p.from, h: 9, c: "20100", n: 41 }] : await smallQ(sql).then(r => /oapp|OPD/.test(sql) ? [] : r), p.from, p.to, WARDS), fetchedAt: "2026-12-25 14:00" }),
    queryJourney: async (p, rep, merge) => {
      merges.push([p.label, mode, merge]);
      const visit = { vstdttm: p.from + " 08:00", cln: "10100", ovstost: 1, nrxtime: 810, drxtime: 840, has_lab: 0, has_xr: 0, rx_prtdttm: p.from + " 08:50" };
      return { ...await buildJourneyWithFull(async () => Array.from({ length: 203 }, () => visit), p.from, p.to, () => {}, rep, merge), fetchedAt: "2026-12-25 14:00" };
    },
  });
  const opd = r => r.clin.find(c => c.id === "10100").n, opdJ = r => r.clinics.find(c => c.id === "10100").n, prevM = parsePeriod(sp("month=2026-11"), today);
  for (const [mode, period, rounded, n] of [["round5", curM, true, 205], ["round5", prevM, undefined, 203], ["exact", curM, false, 203]]) {
    const s = monthStore(mode), [rep, jr] = [await s.getReportPair(period), await s.getJourneyPair(period)], name = `${mode} ${period.label}`;
    assert.deepEqual([rep.masked.rounded, opd(rep.masked), opdJ(jr.masked)], [rounded, n, n], name);
    assert.equal(jr.masked.rounded, rounded, name);
    assert.deepEqual([opd(rep.full), opdJ(jr.full)], [203, 203], name);
  }
  assert.deepEqual(merges, [["2026-12", "round5", true], ["2026-11", "round5", false], ["2026-12", "exact", false]]);

  // scanPeriodView กรองเฉพาะวันในช่วง
  const sc = scanPeriodView("ok", ["pharmacy"], {
    updatedAt: "2026-12-25 14:00",
    days: {
      "2026-12-23": { pharmacy: { n: 6, med: 15, p25: 10, p75: 20, p80: 22, miss: 0, bad: 0, dup: 0 } },
      "2026-12-24": { pharmacy: { n: 8, med: 18, p25: 12, p75: 24, p80: 26, miss: 0, bad: 0, dup: 0 } },
    },
  }, { from: "2026-12-24", until: "2026-12-24" });
  assert.equal(sc.days.length, 1);
  assert.equal(sc.days[0].day, "2026-12-24");
  assert.equal(sc.days[0].pharmacy.med, 18);
});
