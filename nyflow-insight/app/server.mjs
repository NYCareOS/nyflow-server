import { overview, overviewAccess } from "./overview.mjs";
import { createAlertStrip } from "./alert-strip.mjs";
import { createOrigin, goodOriginKey } from "./origin.mjs";
import { createErLink, ER_LINK_WORDS } from "./er-link.mjs";
import http from "node:http";
import fs from "node:fs";
import { createHash, timingSafeEqual } from "node:crypto";
import { withReadOnly } from "./db.mjs";
import { buildReport, buildReportWithFull, assertAggregate, wordsFor, addDays, LATEST } from "./report.mjs";
import { buildJourneyWithFull, JOURNEY_WORDS } from "./journey.mjs";
import { createFullAuth } from "./full.mjs";
import { createPeriodStore, parseBottleneckPeriod, parsePeriod, PeriodError } from "./period.mjs";
import { buildBottleneck, BOTTLENECK_WORDS } from "./bottleneck.mjs";
import { CompareError, COMPARE_WORDS, compare, createCompare, parseCompare } from "./compare.mjs";
import { ROOMS, goodKey, readBody, createStore, createScanServer, scanView, scanPeriodView, scanWeekOf } from "./scan.mjs";
import { MODES, PUBLISH_HOUR, hideCounts, keepState, openWeek, round5, scanWeekDue, todayOut, weekOut, weekDue, weekReady } from "./publish.mjs";
import { createBoxes, createPeople, BoxError } from "./boxes.mjs";
import { createImports, ImportError, MAX_BODY } from "./import.mjs";
import { SQL as SCAN_SQL, startMatching } from "./match.mjs";
import { INTERNAL_PORT, bedsOf, createInternalServer, goodInternalKey } from "./internal.mjs";
import { thai, minsSince, replicaLag, statusOf, healthWord, hiwinBadge } from "./health.mjs";

const { version } = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const env = process.env, FILE = "/data/latest.json", PUB = new URL("./public/", import.meta.url);
const log = (event, extra = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), event, ...extra }));
const num = (k, d, min) => { const v = Number(env[k] || d); if (!(v >= min)) stop(`${k} ต้องเป็นตัวเลขตั้งแต่ ${min}`); return v; };
function stop(msg) { console.error("ตั้งค่าไม่ถูกต้อง: " + msg); process.exit(1); }

for (const k of ["DB_HOST", "DB_USER", "DB_PASSWORD", "DB_NAME"]) if (!env[k]) stop(`ยังไม่ได้ใส่ ${k} ในไฟล์ .env`);
const checkMode = process.argv[2]?.startsWith("--check");
if (!checkMode && (env.VIEW_PASSWORD || "").length < 12) stop("VIEW_PASSWORD ต้องยาวอย่างน้อย 12 ตัว");
const db = { host: env.DB_HOST, port: num("DB_PORT", 3306, 1), user: env.DB_USER, password: env.DB_PASSWORD, database: env.DB_NAME };
// MySQL 8: ใช้กุญแจสาธารณะที่ IT ใส่เอง ไม่รับกุญแจจากเครือข่ายโดยไม่ตรวจ
const key = (env.DB_PUBLIC_KEY || "").replace(/-----[^-]+-----|\s/g, "");
if (key) db.serverPublicKey = `-----BEGIN PUBLIC KEY-----\n${key.match(/.{1,64}/g).join("\n")}\n-----END PUBLIC KEY-----\n`;
const every = num("FETCH_MINUTES", 5, 5), staleDay = num("STALE_DAY_MINUTES", 30, 10), staleNight = num("STALE_NIGHT_MINUTES", 120, 10), lagMax = num("REPLICA_LAG_MINUTES", 15, 1);
// ยอดของวันนี้: round5 = ปัดทีละ 5 ทุกหน้า, exact = ยอดตรง (คนที่จดเลขไว้หลายวันลบกันแล้วรู้กลุ่ม 1-4 ครั้งได้)
const mode = env.TODAY_COUNTS || MODES[0];
if (!MODES.includes(mode)) stop(`TODAY_COUNTS ต้องเป็น ${MODES.join(" หรือ ")}`);
// ที่มาของผู้ป่วย ER และเวลาคัดกรอง/LOS จาก NYFlow Link เว้นว่าง = ไม่แสดง
const originKey = env.INTERNAL_ORIGIN_KEY || "";
if (originKey && !goodOriginKey(originKey)) stop("INTERNAL_ORIGIN_KEY ต้องเป็นตัวอักษรอังกฤษหรือตัวเลข 32-128 ตัว หรือเว้นว่างเพื่อปิด");
const origin = createOrigin({ key: originKey, mode, now: thai, log, every });
const erLink = createErLink({ key: originKey, mode, now: thai, log, every });
// รหัสหอ:ชื่อ:เตียง เว้นเตียงว่างได้ถ้ายังไม่ยืนยัน
const wards = (env.WARDS || "02:Ward1:40,03:Ward2:40,01:ห้องคลอด LR:").split(",").map(s => {
  const [code, label, beds] = s.split(":").map(x => x.trim());
  if (!code || !label || (beds && !/^[1-9]\d{0,3}$/.test(beds))) stop("WARDS ต้องเป็น รหัส:ชื่อ:จำนวนเตียง");
  return { code, label, beds: beds ? Number(beds) : null };
});
// ช่องภายในให้ Notify อ่านเลขเตียงตรงไปเทียบเกณฑ์ เว้นว่าง = ปิด แล้ว Notify ใช้เลขที่ปัดแทน
const internalKey = env.INTERNAL_BEDS_KEY || "";
if (internalKey && !goodInternalKey(internalKey)) stop("INTERNAL_BEDS_KEY ต้องเป็นตัวอักษรอังกฤษหรือตัวเลข 32-128 ตัว หรือเว้นว่างเพื่อปิด");
const words = new Set([...wordsFor(wards), ...JOURNEY_WORDS, ...ER_LINK_WORDS, ...COMPARE_WORDS, ...BOTTLENECK_WORDS, ...ROOMS, ...MODES]);

// ตัวรับสแกน (เลือกใช้): เปิดเมื่อใส่ IP กล่องอย่างน้อย 1 ห้อง หรือตั้งผู้ดูแลกล่อง (ใช้บัญชีฐานเดียวกันหรือแยกบัญชีได้)
const ips = k => (env[k] || "").split(",").map(s => s.trim()).filter(Boolean).map(s => /^\d{1,3}(\.\d{1,3}){3}$/.test(s) ? s : stop(`${k} ต้องเป็น IP คั่นด้วย ,`));
const scanRooms = Object.fromEntries(ROOMS.map((r, i) => { const p = ["RX", "ER"][i]; return [r, { key: env[p + "_SCANNER_KEY"], ips: ips(p + "_ALLOWED_IP"), screens: ips(p + "_SCREEN_IP"), p }]; }).filter(([, x]) => {
  if (!x.ips.length && (x.key || x.screens.length)) stop(`ใส่ ${x.p}_ALLOWED_IP (IP ของกล่อง) ด้วย`);
  return x.ips.length;
}));
let people;
try { people = createPeople(env.SCAN_ADMINS, env.SCAN_VIEWERS, env.VIEW_PASSWORD); } catch (e) { stop(e.message); }
let fullAuth;
try { fullAuth = createFullAuth({ usersEnv: env.FULL_COUNT_USERS, allowViewUser: env.FULL_COUNT_ALLOW_VIEW_USER, ttlMinutes: num("FULL_COUNT_TTL_MINUTES", 15, 5), viewPassword: env.VIEW_PASSWORD, auditFile: "/data/full-audit.jsonl", log }); } catch (e) { stop(e.message); }
const scanOn = people.on || Object.keys(scanRooms).length > 0; // ใส่ SCAN_ADMINS อย่างเดียวก็เปิดได้ แล้วเพิ่มกล่องจากหน้าเว็บ
// ใน Docker คำขอจากเครื่องตัวเองมาเป็น IP gateway ของ Docker ไม่ใช่ 127.0.0.1 ค่านี้จึงไม่ตรงกับกล่องจริงเลย
for (const x of Object.values(scanRooms)) if (x.ips.some(ip => ip.startsWith("127."))) console.warn(`คำเตือน: ${x.p}_ALLOWED_IP เป็น 127.x กล่องสแกนจะถูกปฏิเสธทุกครั้ง ให้ใส่ IP จริงของกล่อง`);
const pendingHours = num("SCAN_PENDING_HOURS", 24, 1);
const scanUser = env.SCAN_DB_USER || env.DB_USER;
const scanPass = (env.SCAN_DB_USER && env.SCAN_DB_USER !== env.DB_USER) ? env.SCAN_DB_PASSWORD : (env.SCAN_DB_PASSWORD || env.DB_PASSWORD);
if (scanOn) {
  if (!scanUser || !scanPass) stop("เปิดรับสแกนแล้ว แต่ยังไม่ได้ใส่ชื่อหรือรหัสผ่านบัญชีฐานข้อมูล (SCAN_DB_USER/SCAN_DB_PASSWORD หรือ DB_USER/DB_PASSWORD)");
  if (pendingHours > 72) stop("SCAN_PENDING_HOURS ต้องไม่เกิน 72");
  const all = Object.values(scanRooms), box = all.flatMap(x => x.ips), keys = all.map(x => x.key).filter(Boolean);
  if (new Set(box).size < box.length || new Set(keys).size < keys.length) stop("แต่ละห้องต้องใช้ IP กล่องและรหัสกล่องคนละค่า");
}
const scanDb = { ...db, user: scanUser, password: scanPass };

const problem = e => e.code === "WRITABLE" ? "writable" : e.code === "PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED" ? "key" : /ACCESS_DENIED|DBACCESS/.test(e.code) ? "login"
  : /^E(TIMEDOUT|CONN|HOST|NET|NOTFOUND|AI_)|PROTOCOL_/.test(e.code || "") ? "network" : "other";
const skipped = (part, e) => log("part_skipped", { part, code: e.code || "UNKNOWN" }); // ไม่บันทึก message เพราะอาจมีค่าจากฐานปน

if (process.argv[2] === "--check-scan") { // ตรวจบัญชีจับคู่สแกนโดยไม่อ่านข้อมูลใคร (ช่วงเวลาว่าง)
  if (!scanOn) stop("ยังไม่ได้ตั้งค่าตัวรับสแกน");
  try {
    await withReadOnly(scanDb, async q => {
      const none = ["0", "1900-01-01 00:00:00", "1900-01-01 00:00:00"];
      const w = [...none.slice(1), ...none.slice(1)]; await q(SCAN_SQL.latest.pharmacy, w); await q(SCAN_SQL.latest.er, w); await q(SCAN_SQL.er, none); await q(SCAN_SQL.pharmacy, none);
      const idx = (await q("SHOW INDEX FROM ovst")).some(x => x.Column_name === "hn" && Number(x.Seq_in_index) === 1);
      console.log(`บัญชีจับคู่สแกน: ผ่าน\nดัชนี HN ใน ovst: ${idx ? "มี" : "ไม่มี (จะช้า แจ้งทีม OPD ก่อนเปิดใช้)"}\n` + Object.entries(scanRooms).map(([r, x]) => `${r}: รหัสกล่อง ${goodKey(x.key) ? "พร้อม" : "ยังใช้ไม่ได้"}`).join("\n"));
    });
    process.exit(0);
  } catch (e) { console.error(`ไม่ผ่าน: ${problem(e)} (${e.code || "UNKNOWN"})`); process.exit(1); }
}

if (checkMode) {
  const [from, until] = process.argv.slice(3);
  const ok = d => /^\d{4}-\d\d-\d\d$/.test(d || "") && !Number.isNaN(Date.parse(d)) && addDays(d, 0) === d;
  if (!ok(from) || !ok(until) || until < from || addDays(from, 31) <= until) stop("ใช้ --check วันแรก วันสุดท้าย เช่น --check 2026-12-07 2026-12-13 (ไม่เกิน 31 วัน)");
  try {
    await withReadOnly(db, async (q, info) => {
      const r = await buildReport(q, from, addDays(until, 1), wards, skipped), lag = await replicaLag(q);
      assertAggregate(r, words);
      const n = id => r.clin.find(c => c.id === id).n, s = v => v ?? "ดึงไม่ได้";
      console.log(["บัญชีอ่านอย่างเดียว: ผ่าน", `ฐานสำรองตามหลัง: ${lag === null ? "ไม่ทราบ (บัญชีนี้ดูสถานะการคัดลอกไม่ได้ หรือไม่ใช่ฐานสำรอง)" : lag < 0 ? "การคัดลอกหยุดอยู่" : lag + " วินาที"}`, `ฐานตั้งเป็น read_only: ${info.readOnlyServer ? "ใช่" : "ไม่ใช่ (โปรดยืนยันว่าเป็นฐานสำรอง)"}`, `ช่วง: ${from} ถึง ${until}`,
        `รับบริการทั้งหมด: ${n("all")}`, `OPD: ${n("10100")}`, `ER: ${n("20100")}`, `มาตรงวันนัด: ${s(r.total.appt)}`, `คิว OPD: ${s(r.total.wait)}`,
        `ยอดกระทบกัน: ${r.balanced === null ? "ตรวจไม่ครบ" : r.balanced ? "ตรง" : "ไม่ตรง"}`, `ส่วนที่ดึงไม่ได้: ${r.missing.join(", ") || "ไม่มี"}`, JSON.stringify(r)].join("\n"));
    });
    process.exit(0);
  } catch (e) {
    console.error(`ไม่ผ่าน: ${problem(e)} (${e.code || "UNKNOWN"})${e.privileges ? " สิทธิ์ที่เกิน: " + e.privileges.join(", ") : ""}`);
    process.exit(1);
  }
}

const RULES = 8; // เพิ่มเลขทุกครั้งที่เปลี่ยนวิธีซ่อนกลุ่มเล็ก: ผลที่ซ่อนแบบเก่าต้องไม่ถูกแสดงต่อ
let state = { rules: RULES, mode, scanWeek: null, fetchedAt: null, latest: null, today: null, week: null, weekAt: null, journeyToday: null, journeyWeek: null }, error = null, tried = false;
let exactBeds = null; // ห้ามใส่ใน state: state ถูกเขียนลงไฟล์และส่งออกหน้าเว็บ
let fullState = { today: null, week: null, journeyToday: null, journeyWeek: null }; // โหมดเลขเต็มอยู่ในแรมเท่านั้น ห้ามเขียนลง latest.json หรือส่งให้จอรวม
try { const old = JSON.parse(fs.readFileSync(FILE, "utf8")); if (old.rules === RULES) state = keepState(old, mode); } catch { /* เริ่มครั้งแรกยังไม่มีไฟล์ */ }

async function fetchJourneyPair(q, from, to, report, merge) {
  try { return await buildJourneyWithFull(q, from, to, skipped, report, merge); }
  catch (e) { if (e.fatal) throw e; skipped("journey", e); return { masked: null, full: null }; }
}

const cmp = createCompare({ file: "/data/compare.json", log });
const periods = createPeriodStore({
  mode,
  words,
  everyMinutes: every,
  maxConcurrent: 2,
  queryReport: period => withReadOnly(db, async q => {
    const pair = await buildReportWithFull(q, period.from, period.to, wards, skipped, null, period.kind !== "day");
    return { ...pair, fetchedAt: thai() };
  }),
  queryJourney: (period, reportMasked, merge) => withReadOnly(db, async q => {
    const pair = await fetchJourneyPair(q, period.from, period.to, reportMasked, merge);
    return { ...pair, fetchedAt: thai() };
  }),
  queryErLink: period => erLink.fetchPeriod(period),
  queryBottleneck: period => withReadOnly(db, async q => ({ ...await buildBottleneck(q, period, skipped), fetchedAt: thai() })),
});
/** เติมสรุปรายสัปดาห์ของหน้าเปรียบเทียบ แยกจากรอบหลัก: พลาดแล้วหน้าอื่นต้องไม่กระทบ */
async function fillCompare() {
  try { await withReadOnly(db, q => cmp.refresh(q, thai().slice(0, 10))); }
  catch (e) { log("compare_failed", { problem: problem(e), code: e.code || "UNKNOWN" }); }
}

async function fetchAll() {
  const linked = Promise.all([origin.refresh(), erLink.refreshToday()]); // แยกจาก HiWin: ไม่โยน error และรอไม่เกิน 3 วินาที
  try {
    await withReadOnly(db, async q => {
      const now = thai(), day = now.slice(0, 10), limit = thai(Date.now() + 5 * 6e4), since = addDays(day, -1);
      const [{ t }] = await q(LATEST, [since, limit, since, limit, limit]), lag = await replicaLag(q);
      let { week, weekAt, journeyWeek, scanWeek } = state;
      let { week: fullWeek, journeyWeek: fullJourneyWeek } = fullState;
      const due = weekDue({ week, now, latest: t, lag, lagMax });
      if (due) {
        const freshPair = await buildReportWithFull(q, due.from, addDays(due.until, 1), wards, skipped, null, true);
        const journeyPair = await fetchJourneyPair(q, due.from, addDays(due.until, 1), freshPair.masked);
        if (weekReady({ old: week, week: freshPair.masked, journey: journeyPair.masked, day })) {
          [week, journeyWeek, weekAt] = [freshPair.masked, journeyPair.masked, now];
          [fullWeek, fullJourneyWeek] = [freshPair.full, journeyPair.full];
        } else log("week_waiting", { missing: freshPair.masked.missing });
      } else if (fullAuth.on && week && !fullWeek) {
        // หลังรีสตาร์ตเซิร์ฟเวอร์: สร้างเลขเต็มของสัปดาห์เดิมในแรมโดยไม่แตะ state.week ที่เผยแพร่แล้ว
        const fWeek = await buildReportWithFull(q, week.from, addDays(week.until, 1), wards, skipped);
        const fJourney = await fetchJourneyPair(q, week.from, addDays(week.until, 1), week);
        [fullWeek, fullJourneyWeek] = [fWeek.full, fJourney.full];
      }
      const due2 = scan?.store.report() && scanWeekDue({ scanWeek, week, waiting: scan.store.pending().map(x => thai(x.at).slice(0, 10)) });
      if (due2) scanWeek = scanWeekOf(due2, scan.store.report(), scan.store.unsure(), scan.store.total());
      // วันนี้ทำทีหลังเสมอ: ต้องซ่อนให้เข้ากับยอดผู้ป่วยในของสัปดาห์ที่แสดงอยู่ แล้วจึงปัด
      const rawPair = await buildReportWithFull(q, day, addDays(day, 1), wards, skipped, week);
      const raw = rawPair.masked;
      const jTodayPair = await fetchJourneyPair(q, day, addDays(day, 1), raw, mode !== "exact");
      const today = todayOut(raw, mode), journeyToday = todayOut(jTodayPair.masked, mode);
      const next = { rules: RULES, mode, fetchedAt: now, latest: t.startsWith("1000") ? null : t, lag, today, week, weekAt, journeyToday, journeyWeek, scanWeek };
      assertAggregate(next, words);
      const nextFull = { today: rawPair.full, week: fullWeek, journeyToday: jTodayPair.full, journeyWeek: fullJourneyWeek };
      assertAggregate(nextFull, words);
      fs.writeFileSync(FILE + ".tmp", JSON.stringify(next));
      fs.renameSync(FILE + ".tmp", FILE);
      state = next;
      fullState = nextFull;
      exactBeds = bedsOf(raw, now);
    });
    if (error) log("recovered");
    error = null;
    log("fetched", { missing: [...new Set([...state.today.missing, ...(state.week?.missing ?? [])])] });
  } catch (e) {
    error = problem(e);
    log("fetch_failed", { problem: error, code: e.code || "UNKNOWN", ...(e.privileges && { privileges: e.privileges }) });
  }
  await linked;
  if (state.week?.from && state.week?.until) await erLink.refreshWeek(state.week.from, state.week.until);
  tried = true;
  if (!error) await fillCompare();
  setTimeout(fetchAll, every * 6e4);
}

const status = () => statusOf({ state, error, every, staleDay, staleNight, lagMax });

let scan = null, scanFailed = false;
if (scanOn) try { // ตัวรับสแกนมีปัญหาต้องไม่พาหน้าเว็บยอดรวมล้ม
  const store = createStore({ dir: "/data", pendingHours });
  const matching = startMatching({ store, log, withDb: work => withReadOnly(scanDb, work) });
  const boxes = createBoxes({ dir: "/data", log, envIps: Object.values(scanRooms).flatMap(x => x.ips) });
  if (people.on) { const look = () => boxes.probe().catch(() => {}).finally(() => setTimeout(look, 3e4)); look(); }
  createScanServer({ rooms: scanRooms, boxes, store, log, degraded: matching.failing })
    .on("error", e => { scanFailed = true; log("scan_listen_failed", { code: e.code || "UNKNOWN" }); }).listen(8090, () => log("scan_started", { rooms: Object.keys(scanRooms) }));
  scan = { store, matching, boxes, imports: createImports({ dir: "/data", store, withDb: work => withReadOnly(scanDb, work) }) };
} catch (e) { scanFailed = true; log("scan_start_failed", { code: e.code || "UNKNOWN" }); }
const scanHealth = () => !scanOn ? "off" : scanFailed ? "error" : scan.matching.failing() ? "degraded" : "ok";

if (internalKey) createInternalServer(internalKey, () => exactBeds)
  .on("error", e => log("internal_listen_failed", { code: e.code || "UNKNOWN" })).listen(INTERNAL_PORT, () => log("internal_started"));

const digest = s => createHash("sha256").update(s).digest();
const want = digest("Basic " + Buffer.from("nyflow:" + env.VIEW_PASSWORD).toString("base64"));
const permitted = overviewAccess(env);
const readAlerts = createAlertStrip({ profiles: env.NYFLOW_PROFILES, key: env.INTERNAL_ALERTS_KEY, log });
const files = { "/details": ["index.html", "text/html"], "/": ["index.html", "text/html"], "/app.css": ["app.css", "text/css"], "/app.js": ["app.js", "text/javascript"], "/shell.js": ["shell.js", "text/javascript"], "/full-ui.js": ["full-ui.js", "text/javascript"], "/period-ui.js": ["period-ui.js", "text/javascript"], "/journey": ["journey.html", "text/html"], "/journey.js": ["journey.js", "text/javascript"], "/bottleneck.js": ["bottleneck.js", "text/javascript"], "/compare.js": ["compare.js", "text/javascript"], "/report.js": ["report.js", "text/javascript"] };
const head = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" };

// /boxes.css คือ app.css เดิม แต่เปิดด้วยรหัสของหน้านี้ เพราะคนที่ใช้อาจไม่มีรหัสดู Dashboard
const boxFiles = { "/boxes": ["boxes.html", "text/html"], "/boxes.js": ["boxes.js", "text/javascript"], "/boxes.css": ["app.css", "text/css"], "/boxes-shell.js": ["shell.js", "text/javascript"] };
// หน้าจัดการกล่อง: สิทธิ์แยกจากรหัสดูหน้าเว็บ ปิดสนิทเมื่อไม่ได้ตั้ง SCAN_ADMINS
function boxPages(req, path, send) {
  const json = (code, x) => send(code, "application/json", JSON.stringify(x));
  if (!people.on) return send(404, "text/plain", "ไม่พบหน้า");
  const who = people.who(req.headers.authorization);
  if (who === false) return send(429, "text/plain", "ใส่รหัสผิดหลายครั้ง รอ 1 นาทีแล้วลองใหม่", { "Retry-After": "60" });
  if (!who) return send(401, "text/plain", "หน้านี้ใช้ชื่อและรหัสของหน้าจัดการกล่อง", { "WWW-Authenticate": 'Basic realm="NYFlow boxes", charset="UTF-8"' });
  if (!scan) return json(503, { error: "ตัวรับสแกนยังไม่ทำงาน ดู log ของระบบ" });
  if (boxFiles[path]) return req.method === "GET" ? send(200, boxFiles[path][1], fs.readFileSync(new URL(boxFiles[path][0], PUB))) : send(405, "text/plain", "GET only");
  if (req.method === "GET") return json(200, { who: who.name, admin: who.admin, now: Date.now(), ...scan.boxes.view(who.admin), ...(who.admin && { imports: scan.imports.view() }) });
  if (!who.admin) return json(403, { error: "บัญชีนี้ดูได้อย่างเดียว ถ้าต้องแก้ให้แจ้ง IT" });
  // หัวนี้เว็บอื่นส่งแทนผู้ดูแลไม่ได้ (เบราว์เซอร์ต้องขออนุญาตก่อน และระบบไม่อนุญาต)
  if (req.method !== "POST" || req.headers["x-nyflow-boxes"] !== "1") return json(405, { error: "คำขอไม่ถูกต้อง" });
  if (path === "/api/boxes/import") return importScans(req, who.name, json);
  readBody(req).then(body => {
    const r = scan.boxes.change(who.name, body);
    log("box_changed", { who: who.name, action: body.action, id: r.id });
    json(200, r);
  }).catch(e => { if (!(e instanceof BoxError)) log("box_change_failed", { code: e.code || "UNKNOWN" }); json(e instanceof BoxError ? 400 : 503, { error: e instanceof BoxError ? e.message : "บันทึกไม่ได้ ยังไม่มีอะไรเปลี่ยน" }); });
}

/** ไฟล์มี HN จึงรับเฉพาะ HTTPS (Caddy ใส่หัวนี้เองเสมอ) หรือเปิดบนเครื่องกลางเอง ไม่เขียนไฟล์ลงดิสก์และไม่ใส่ข้อความผิดพลาดลง log */
async function importScans(req, who, json) {
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(req.headers.host || "");
  if (req.headers["x-forwarded-proto"] !== "https" && !local) return json(403, { error: "ไฟล์มี HN ต้องเปิดหน้านี้ผ่าน https ก่อน" });
  try {
    if (Number(req.headers["content-length"]) > MAX_BODY) throw new ImportError("ไฟล์รวมกันใหญ่เกินไป เลือกให้น้อยลง", 413);
    const body = await readBody(req, MAX_BODY), { action, id } = body ?? {};
    if (action === "preview") return json(200, await scan.imports.preview(who, body.files));
    if (action !== "save" && action !== "undo") throw new ImportError("ไม่รู้จักคำสั่งนี้");
    const r = scan.imports[action](who, id);
    log(action === "save" ? "scan_import_saved" : "scan_import_undone", { who, days: r.saved ?? r.removed });
    json(200, r);
  } catch (e) {
    if (e instanceof ImportError) return json(e.status, { error: e.message });
    log("scan_import_failed", { code: e.code || "UNKNOWN" });
    json(503, { error: "ทำไม่สำเร็จ ฐานสำรองหรือดิสก์มีปัญหา ลองใหม่ ถ้ายังไม่ได้ให้ดู log ของระบบ" });
  }
}

http.createServer((req, res) => {
  const send = (code, type, body, extra) => { res.writeHead(code, { ...head, "Content-Type": type + "; charset=utf-8", ...extra }); res.end(body); };
  const json = (code, x, extra) => send(code, "application/json", JSON.stringify(x), extra);
  const path = req.url.split("?")[0];
  if (boxFiles[path] || path === "/api/boxes" || path === "/api/boxes/import") return boxPages(req, path, send);
  const fullPost = req.method === "POST" && (path === "/api/full/login" || path === "/api/full/logout");
  if (req.method !== "GET" && !fullPost) return send(405, "text/plain", "GET only");
  if (path === "/health") { const s = status(); return send(200, "application/json", JSON.stringify({ web: "ok", data: healthWord(s, state.today), fetchedAt: s.fetchedAt, scan: scanHealth(), hiwin: hiwinBadge(s, state.today, { demo: db.host === "sample", tried }) })); }
  if (path === "/hiwin.js") return send(200, "text/javascript", fs.readFileSync(new URL("hiwin.js", PUB))); // ไม่มีข้อมูลในไฟล์ ใช้ร่วมกันทุกหน้าที่รหัสต่างกัน
  if (path === "/" || path === "/overview.js" || path === "/api/overview") {
    if (permitted(req.headers)) {
      if (path === "/api/overview") return send(200, "application/json", JSON.stringify(overview(state.today, status(), db.host === "sample", origin.view())));
      const script = path === "/overview.js";
      return send(200, script ? "text/javascript" : "text/html", fs.readFileSync(new URL(script ? "overview.js" : "overview.html", PUB)));
    }
    if (path !== "/") return send(403, "text/plain", "เครื่องนี้ไม่ได้รับสิทธิ์ดูภาพรวม");
  }
  if (!timingSafeEqual(digest(req.headers.authorization || ""), want)) return send(401, "text/plain", "ต้องใส่รหัสดูหน้าเว็บ", { "WWW-Authenticate": 'Basic realm="NYFlow", charset="UTF-8"' });
  // แยกจาก /api/data และ /api/journey เพราะ Notify เองต้องอ่านข้อมูลสองเส้นทางนี้
  if (path === "/api/notify/alert-strip") return readAlerts().then(data =>
    data ? json(200, data) : json(503, { error: "notify_unavailable" }));
  if (path === "/alert-strip.js") return send(200, "text/javascript", fs.readFileSync(new URL("alert-strip.js", PUB)));
  const secureCookie = Boolean(req.headers["x-nyflow-overview"] || req.headers["x-forwarded-proto"] === "https");
  const fullScanPayload = () => scanView(scanHealth(), ROOMS.filter(r => scanRooms[r] || scan?.boxes.rooms().includes(r)), scan && scan.store.report(), thai().slice(0, 10), { unsure: scan?.store.unsure(), total: scan?.store.total(), week: state.scanWeek });
  const periodScanPayload = (period, isFull) => { const out = scanPeriodView(scanHealth(), ROOMS.filter(r => scanRooms[r] || scan?.boxes.rooms().includes(r) || (r === "pharmacy" && scan?.imports.any())), scan && scan.store.report(), { from: period.from, until: period.until, unsure: scan?.store.unsure(), total: scan?.store.total(), round: !isFull && mode !== "exact" ? round5 : null });
    return !isFull && mode !== "exact" && openWeek(period) ? { ...out, receive: hideCounts(out.receive) } : out; };
  if (path === "/api/full/status") {
    const auth = fullAuth.authorize(req.headers.cookie);
    return json(200, { enabled: fullAuth.on, active: Boolean(auth), user: auth?.user || null, via: auth?.via || null, hasUsers: fullAuth.hasUsers, remainingMs: auth?.remainingMs || 0, ttlMinutes: fullAuth.ttlMinutes });
  }
  if (path === "/api/full/login") {
    if (!fullAuth.hasUsers) return json(404, { error: "ยังไม่ได้ตั้งรายชื่อผู้มีสิทธิ์รายบุคคล" });
    if (req.headers["x-nyflow-full"] !== "1") return json(403, { error: "คำขอไม่ถูกต้อง" });
    return readBody(req).then(body => {
      const r = fullAuth.login(body?.user, body?.password, { secure: secureCookie });
      if (!r.ok) return json(r.status, { error: r.error }, r.status === 429 ? { "Retry-After": "60" } : undefined);
      return json(200, { user: r.user, via: "session", remainingMs: r.remainingMs }, { "Set-Cookie": r.cookie });
    }).catch(() => json(400, { error: "รูปแบบข้อมูลไม่ถูกต้อง" }));
  }
  if (path === "/api/full/logout") {
    if (req.headers["x-nyflow-full"] !== "1") return json(403, { error: "คำขอไม่ถูกต้อง" });
    const r = fullAuth.logout(req.headers.cookie, { secure: secureCookie });
    return json(200, { ok: true }, { "Set-Cookie": r.cookie });
  }
  if (path === "/api/full/data") {
    if (!fullAuth.on) return json(404, { error: "ยังไม่ได้เปิดโหมดเลขเต็ม" });
    const auth = fullAuth.authorize(req.headers.cookie);
    if (!auth) return json(401, { error: "ต้องเข้าสู่ระบบโหมดเลขเต็มก่อน" });
    fullAuth.auditView(auth, "data");
    return json(200, { status: status(), origin: origin.viewFull(), today: fullState.today, week: fullState.week, weekAt: state.weekAt, scan: fullScanPayload(), full: { user: auth.user, via: auth.via, remainingMs: auth.remainingMs } });
  }
  if (path === "/api/full/journey") {
    if (!fullAuth.on) return json(404, { error: "ยังไม่ได้เปิดโหมดเลขเต็ม" });
    const auth = fullAuth.authorize(req.headers.cookie);
    if (!auth) return json(401, { error: "ต้องเข้าสู่ระบบโหมดเลขเต็มก่อน" });
    fullAuth.auditView(auth, "journey");
    const erLinkFull = { today: erLink.viewFull("today"), week: erLink.viewFull("week") };
    assertAggregate(erLinkFull, words);
    return json(200, { status: status(), today: fullState.journeyToday || null, week: fullState.journeyWeek || null, weekAt: state.weekAt, erLink: erLinkFull, report: { version, sample: db.host === "sample" }, full: { user: auth.user, via: auth.via, remainingMs: auth.remainingMs } });
  }
  if (path === "/api/period/data" || path === "/api/full/period/data" || path === "/api/period/journey" || path === "/api/full/period/journey") {
    const isFull = path.startsWith("/api/full/");
    const isJourney = path.endsWith("/journey");
    let auth = null;
    if (isFull) {
      if (!fullAuth.on) return json(404, { error: "ยังไม่ได้เปิดโหมดเลขเต็ม" });
      auth = fullAuth.authorize(req.headers.cookie);
      if (!auth) return json(401, { error: "ต้องเข้าสู่ระบบโหมดเลขเต็มก่อน" });
    }
    let period;
    try { period = parsePeriod(new URL(req.url, "http://x").searchParams, thai().slice(0, 10), thai(Date.now() - PUBLISH_HOUR * 36e5).slice(0, 10)); }
    catch (e) { return json(e instanceof PeriodError ? e.status : 400, { error: e.message }); }
    const job = isJourney ? periods.getJourneyPair(period) : periods.getReportPair(period);
    return job.then(pair => {
      if (isFull) fullAuth.auditView(auth, `${isJourney ? "period_journey" : "period_data"}:${period.label}`);
      const fullInfo = isFull ? { full: { user: auth.user, via: auth.via, remainingMs: auth.remainingMs } } : { fullAvailable: fullAuth.on };
      if (isJourney) {
        return json(200, { period, status: status(), journey: isFull ? pair.full : pair.masked, erLink: isFull ? pair.erLinkFull : pair.erLinkMasked, fetchedAt: pair.fetchedAt, report: { version, sample: db.host === "sample" }, ...fullInfo });
      }
      return json(200, { period, status: status(), data: isFull ? pair.full : pair.masked, fetchedAt: pair.fetchedAt, scan: periodScanPayload(period, isFull), ...fullInfo });
    }).catch(e => {
      if (e instanceof PeriodError) return json(e.status, { error: e.message });
      log("period_failed", { path, problem: problem(e), code: e.code || "UNKNOWN" });
      return json(503, { error: "ดึงข้อมูลช่วงที่เลือกไม่ได้ ลองใหม่อีกครั้ง" });
    });
  }
  if (path === "/api/period/bottleneck" || path === "/api/full/period/bottleneck") {
    const isFull = path.startsWith("/api/full/"), auth = isFull && fullAuth.on ? fullAuth.authorize(req.headers.cookie) : null;
    if (isFull && !fullAuth.on) return json(404, { error: "ยังไม่ได้เปิดโหมดเลขเต็ม" });
    if (isFull && !auth) return json(401, { error: "ต้องเข้าสู่ระบบโหมดเลขเต็มก่อน" });
    let period;
    try { period = parseBottleneckPeriod(new URL(req.url, "http://x").searchParams, thai().slice(0, 10), thai(Date.now() - PUBLISH_HOUR * 36e5).slice(0, 10)); }
    catch (e) { return json(e instanceof PeriodError ? e.status : 400, { error: e.message }); }
    return periods.getBottleneckPair(period).then(pair => {
      if (isFull) fullAuth.auditView(auth, `period_bottleneck:${period.label}`);
      return json(200, { period, bottleneck: isFull ? pair.full : pair.masked, fetchedAt: pair.fetchedAt, full: isFull });
    }).catch(e => {
      if (e instanceof PeriodError) return json(e.status, { error: e.message });
      log("period_failed", { path, problem: problem(e), code: e.code || "UNKNOWN" });
      return json(503, { error: "ดึงข้อมูลช่วงที่เลือกไม่ได้ ลองใหม่อีกครั้ง" });
    });
  }
  if (path === "/api/data") return send(200, "application/json", JSON.stringify({ status: status(), origin: origin.view(), today: state.today, week: weekOut(state.week, mode), weekAt: state.weekAt, fullAvailable: fullAuth.on, scan: scanView(scanHealth(), ROOMS.filter(r => scanRooms[r] || scan?.boxes.rooms().includes(r)), scan && scan.store.report(), thai().slice(0, 10), { unsure: scan?.store.unsure(), total: scan?.store.total(), week: state.scanWeek, round: mode === "exact" ? undefined : round5 }) }));
  if (path === "/api/journey") {
    const erLinkPub = { today: erLink.view("today"), week: erLink.view("week") };
    assertAggregate(erLinkPub, words);
    return send(200, "application/json", JSON.stringify({ status: status(), today: state.journeyToday || null, week: state.journeyWeek || null, weekAt: state.weekAt, erLink: erLinkPub, fullAvailable: fullAuth.on, report: { version, sample: db.host === "sample" } }));
  }
  if (path === "/api/compare") {
    try {
      const today = thai().slice(0, 10), out = compare(cmp.weeks(), parseCompare(new URL(req.url, "http://x").searchParams), today);
      assertAggregate(out, words);
      return send(200, "application/json", JSON.stringify({ today, ...out }));
    } catch (e) {
      if (e instanceof CompareError) return send(400, "application/json", JSON.stringify({ error: e.message }));
      log("compare_failed", { code: e.code || "UNKNOWN" });
      return send(503, "application/json", JSON.stringify({ error: "คำนวณไม่ได้ ดู log ของระบบ" }));
    }
  }
  if (Object.hasOwn(files, path)) return send(200, files[path][1], fs.readFileSync(new URL(files[path][0], PUB)));
  send(404, "text/plain", "ไม่พบหน้า");
}).listen(8080, () => { log("started"); fetchAll(); });
for (const s of ["SIGTERM", "SIGINT"]) process.on(s, () => process.exit(0));
