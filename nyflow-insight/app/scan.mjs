// ตัวรับสแกน HiwinScan: รับ HN จากกล่อง เก็บรอจับคู่ชั่วคราว แล้วเหลือเฉพาะยอดรวม
// สัญญา HTTP ตรงกับกล่องรุ่น rxprod9 (firmware/check.h เทียบคำตอบทุกตัวอักษร ห้ามเปลี่ยนรูปแบบ)
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

export const ROOMS = ["pharmacy", "er"];
const HN = /^[0-9]{1,6}$/;
const plainHn = hn => hn.replace(/^0+/, ""); // ovst.hn เป็นตัวเลข (int) จึงถือว่า 0012 กับ 12 เป็นคนเดียวกัน
const MIN = 6e4, HOUR = 36e5, REPEAT = 10 * MIN, SKEW = 2 * MIN, KEEP_DAYS = 366, TOTAL_DAYS = 11, TARGET = 120; // เกณฑ์: ลงทะเบียนถึงรับยาไม่เกิน 120 นาที
export const thaiSec = ms => new Date(ms + 7 * HOUR).toISOString().slice(0, 19).replace("T", " ");
export const parseThai = s => {
  const t = String(s ?? "").replace("T", " "), ms = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(t) ? Date.parse(t.replace(" ", "T") + "+07:00") : NaN;
  return !Number.isNaN(ms) && thaiSec(ms) === t ? ms : null; // ตัดวันที่ไม่มีจริง เช่น 31 ก.พ.
};

/** Median, P25, P75, P80 เป็นนาทีเต็ม; จำนวน 1-4 คืน -1 และไม่แสดงสถิติ */
export function summarize({ w, miss, bad, dup }) {
  const s = [...w].sort((a, b) => a - b), few = v => (v > 0 && v < 5 ? -1 : v);
  const p = k => { if (s.length < 5) return null; const i = (s.length - 1) * k, a = Math.floor(i); return Math.round(s[a] + ((s[a + 1] ?? s[a]) - s[a]) * (i - a)); };
  return { n: few(s.length), med: p(.5), p25: p(.25), p75: p(.75), p80: p(.8), miss: few(miss), bad: few(bad), dup: few(dup) };
}

/** ลงทะเบียนถึงรับยา เทียบเกณฑ์ 120 นาที เฉพาะคนที่สแกนรับยาและจับคู่ได้
 *  ใช้เฉพาะวันที่มีอย่างน้อย 5 ครั้งและมีเวลารวมครบทุกครั้ง จำนวนจึงเท่ากับที่หน้าเว็บแสดงอยู่แล้ว
 *  ฝั่งที่มี 1-4 ครั้งบอกเป็นขอบเขต (bound 1 = อย่างน้อย, -1 = ไม่เกิน) และไม่แสดงค่าเวลาที่บอกได้ว่าเป็นกี่ครั้ง */
export function receiveOf(report, total, days, merge = false) {
  const use = days.filter(d => report.days[d]?.pharmacy?.n >= 5 && total[d]?.length === report.days[d].pharmacy.n);
  const s = use.flatMap(d => total[d]).sort((a, b) => a - b), n = s.length;
  if (!n) return null;
  const over = s.filter(v => v > TARGET).length, pass = n - over, small = Math.min(over, pass), few = small < 5 && (merge || small > 0), hid = few && n < 10;
  const at = k => { const i = (n - 1) * k, a = Math.floor(i); return hid || (few && (a < 4 || a + 1 > n - 5)) ? null : Math.round(s[a] + ((s[a + 1] ?? s[a]) - s[a]) * (i - a)); };
  const [pct, bound] = hid ? [null, 0] : !few ? [Math.round(100 * pass / n), 0] : over < 5 ? [Math.floor(100 * (n - 4) / n), 1] : [Math.ceil(400 / n), -1];
  return { n, days: use.length, pct, bound, hid, med: at(.5), p25: at(.25), p75: at(.75), p80: at(.8) };
}

/** วันละแถว เฉพาะจำนวนและสถิติ ไม่ส่งช่องอื่นแม้ไฟล์จะมี และซ่อน 1-4 ซ้ำอีกชั้น
 *  merge = ไม่แยก 0 กับ 1-4 (ค่าที่ได้ยังต้องปัดต่อ) ห้องที่ไม่มีสแกนจึงได้แถวเหมือนห้องที่มีน้อย และ left นับเฉพาะเหตุผลที่ถึง 5
 *  left = สแกนที่ไม่ได้นำมาคิดเวลาทุกเหตุผลรวมกัน (-1 = มีแต่บอกเลขไม่ได้, null = วันที่ใช้วิธีจับคู่เดิม ยังไม่ได้แยก) */
function dayRow(day, rooms, report, unsure, merge = false) {
  const left = (x, amb) => { const a = [x.miss, x.bad, amb]; if (merge) return amb === undefined && x.n >= 5 ? null : a.reduce((s, v) => s + (v >= 5 ? v : 0), 0); return amb === undefined ? null : a.some(v => v < 0 || (v > 0 && v < 5)) ? -1 : a.reduce((s, v) => s + v, 0); };
  const pick = (x = merge ? { n: 0, miss: 0, bad: 0 } : null, amb) => { if (!x) return null; const show = x.n >= 5; return { n: x.n > 0 && !show ? -1 : x.n, ...Object.fromEntries(["med", "p25", "p75", "p80"].map(k => [k, show ? x[k] : null])), left: left(x, amb) }; };
  return { day, ...Object.fromEntries(rooms.map(r => [r, pick(report.days[day]?.[r], unsure[day]?.[r])])) };
}
/** ผลสแกนของสัปดาห์ที่จบแล้ว (rough = รายวันแบบไม่แยก 0 กับ 1-4) คิดครั้งเดียวแล้วเก็บไว้ ผลจับคู่ที่มาทีหลังจึงไม่ทำให้เลขที่แสดงไปแล้วเปลี่ยน */
export function scanWeekOf({ from, until }, report, unsure = {}, total = {}) {
  const days = Array.from({ length: 7 }, (_, i) => new Date(Date.parse(from + "T00:00:00Z") + i * 24 * HOUR).toISOString().slice(0, 10));
  return { from, until, receive: receiveOf(report, total, days), days: days.map(d => dayRow(d, ROOMS, report, unsure)), rough: days.map(d => dayRow(d, ROOMS, report, unsure, true)) };
}
/** ข้อมูลที่ส่งให้หน้าเว็บ: แถวสุดท้ายคือวันนี้ ก่อนหน้านั้นคือสัปดาห์ที่เก็บไว้ (ไม่มี = ส่งเฉพาะวันนี้) */
export function scanView(state, rooms, report, today, { unsure = {}, total = {}, week = null, round = null } = {}) {
  const merge = Boolean(round); round ??= x => x;
  const on = report && rooms.includes("pharmacy"), only = x => ({ day: x.day, ...Object.fromEntries(rooms.map(r => [r, x[r]])) });
  return { state, updatedAt: report?.updatedAt ?? null, rooms, week: report && week ? { from: week.from, until: week.until } : null,
    receive: on ? { today: round(receiveOf(report, total, [today], merge)), week: week?.receive ?? null } : null,
    days: report ? [...((merge ? week?.rough : week?.days) ?? []).map(x => round(only(x))), round(dayRow(today, rooms, report, unsure, merge))] : [] };
}

/** ผลสแกนสำหรับช่วงวันที่กำหนดเอง [from, until]: ใช้เฉพาะวันที่มีข้อมูลในช่่วงนั้น */
export function scanPeriodView(state, rooms, report, { from, until, unsure = {}, total = {}, round = null } = {}) {
  const merge = Boolean(round); round ??= x => x;
  const days = [];
  for (let ms = Date.parse(from + "T00:00:00Z"), end = Date.parse(until + "T00:00:00Z"); ms <= end; ms += 24 * HOUR) {
    days.push(new Date(ms).toISOString().slice(0, 10));
  }
  const on = report && rooms.includes("pharmacy");
  const rec = on ? round(receiveOf(report, total, days, merge)) : null;
  const rows = report ? days.filter(d => report.days[d]).map(d => round(dayRow(d, rooms, report, unsure, merge))) : [];
  return {
    state,
    updatedAt: report?.updatedAt ?? null,
    rooms,
    week: { from, until },
    receive: on ? { today: rec, week: rec } : null,
    days: rows,
  };
}

/** ด่านสุดท้ายก่อนเขียน Reporting DB: รับเฉพาะรูปแบบยอดรวมที่กำหนด ช่องอื่นหรือข้อความอื่นถือว่าผิด */
export function assertScanReport(r) {
  const bad = why => { throw Object.assign(new Error("scan report shape"), { code: "NOT_AGGREGATE", why }); };
  if (Object.keys(r).join() !== "updatedAt,days" || parseThai(r.updatedAt + ":00") === null) bad("top");
  for (const [day, rooms] of Object.entries(r.days)) {
    if (parseThai(day + " 00:00:00") === null) bad("day");
    for (const [room, x] of Object.entries(rooms)) {
      if (!ROOMS.includes(room) || Object.keys(x).join() !== "n,med,p25,p75,p80,miss,bad,dup") bad("row");
      for (const k of ["n", "miss", "bad", "dup"]) if (!Number.isInteger(x[k]) || x[k] < -1 || (x[k] > 0 && x[k] < 5)) bad(k);
      for (const k of ["med", "p25", "p75", "p80"]) if (x.n < 5 ? x[k] !== null : !Number.isInteger(x[k]) || x[k] < 0) bad(k);
    }
  }
}

export function writeSafe(file, data) {
  const tmp = file + ".tmp", fd = fs.openSync(tmp, "w", 0o600);
  try { fs.writeSync(fd, JSON.stringify(data)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); } // ลงดิสก์จริงก่อนตอบกล่อง
  fs.renameSync(tmp, file);
}
export const readJson = (file, empty) => {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { if (e.code === "ENOENT") return empty; throw e; } // ไฟล์เสียต้องหยุด ไม่ใช่เริ่มใหม่ทับ
};

/**
 * scan-queue.json  = พื้นที่ชั่วคราว: HN ที่รอจับคู่ + นาทีที่รอแบบไม่มีตัวตนของวันที่ยังไม่ปิดยอด
 *   unsure = จำนวนที่เจอหลาย visit จนเลือกไม่ได้ ต่อวันต่อห้อง เก็บที่นี่เพื่อให้ scan-report.json คงรูปแบบเดิมและถอยรุ่นได้
 *   total = นาทีจากลงทะเบียนถึงรับยาแบบไม่มีตัวตน เก็บ 11 วัน (หนึ่งสัปดาห์ จ.-อา. บวกเวลารอจับคู่นานสุด 72 ชม.) แล้วลบ วันที่ปิดยอดแล้วและมี 1-4 ครั้งลบทันที
 * scan-report.json = Reporting DB: ยอดรวมรายวันเท่านั้น
 * ลบ HN กับบันทึกนาทีที่รออยู่ในการเขียนไฟล์ครั้งเดียวกัน ไฟดับกลางทางจึงไม่หายและไม่นับซ้ำ
 */
export function createStore({ dir, pendingHours = 24, now = Date.now }) {
  const QUEUE = path.join(dir, "scan-queue.json"), REPORT = path.join(dir, "scan-report.json"), maxAge = pendingHours * HOUR;
  fs.rmSync(QUEUE + ".tmp", { force: true });
  let state = readJson(QUEUE, { pending: [], ids: [], days: {} }), report = readJson(REPORT, { updatedAt: "2000-01-01 00:00", days: {} });
  const secret = randomBytes(32); // อยู่ในแรมเท่านั้น ใช้กันสแกนซ้ำหลังลบ HN แล้ว
  const mark = (...v) => createHmac("sha256", secret).update(v.join("|")).digest("base64");
  const seen = new Map(), used = new Map(); // seen: HN -> เวลาที่สแกน, used: ใบยา/visit ที่นับแล้ว -> เวลา
  const remember = (room, hn, at) => { const k = mark(room, hn); seen.set(k, [...(seen.get(k) || []), at]); };
  state.pending = state.pending.map(x => ({ ...x, hn: plainHn(x.hn) })); // รายการค้างจากรุ่นก่อนที่ยังมีศูนย์นำหน้า
  state.pending.forEach(x => remember(x.room, x.hn, x.at));

  const dayOf = at => thaiSec(at).slice(0, 10);
  const openDays = () => dayOf(now() - maxAge - 24 * HOUR); // เก่ากว่านี้ปิดยอดแล้ว ไม่แก้ย้อนหลัง
  const addTo = (days, at, room, change) => {
    const d = dayOf(at);
    if (d < openDays()) return;
    days[d] ??= {}; change(days[d][room] ??= { w: [], miss: 0, bad: 0, dup: 0 });
  };
  const stale = (d, list) => d < dayOf(now() - TOTAL_DAYS * 24 * HOUR) || (d < openDays() && list.length < 5); // เวลารวมที่ถึงเวลาลบ
  function commit(next) {
    next.ids = next.ids.filter(x => x[2] > now());
    for (const d of Object.keys(next.days)) if (d < openDays()) delete next.days[d];
    for (const [d, rooms] of Object.entries(next.unsure || {})) {
      if (d < dayOf(now() - KEEP_DAYS * 24 * HOUR)) delete next.unsure[d];
      else if (d < openDays()) for (const r in rooms) if (rooms[r] > 0 && rooms[r] < 5) rooms[r] = -1; // ปิดยอดแล้วไม่เก็บเลขน้อย
    }
    for (const [d, list] of Object.entries(next.total || {})) if (stale(d, list)) delete next.total[d];
    writeSafe(QUEUE, next);
    state = next;
  }
  function publish(base = report.days) {
    const days = { ...base }, oldest = dayOf(now() - KEEP_DAYS * 24 * HOUR);
    for (const [d, rooms] of Object.entries(state.days)) days[d] = Object.fromEntries(Object.entries(rooms).map(([r, x]) => [r, summarize(x)]));
    for (const d of Object.keys(days)) if (d < oldest) delete days[d];
    const next = { updatedAt: thaiSec(now()).slice(0, 16), days };
    assertScanReport(next);
    writeSafe(REPORT, next);
    report = next;
  }

  publish(); // เผื่อไฟดับหลังลบ HN แต่ก่อนเขียนรายงาน
  return {
    report: () => report,
    pending: () => state.pending,
    unsure: () => state.unsure || {},
    total: () => state.total || {},
    isUsed: (...v) => used.has(mark(...v)),
    /** นำเข้าไฟล์เก่า: "" = เพิ่มยอดของวันนี้ได้ รับเฉพาะวันที่ปิดยอดแล้วและห้องยายังไม่มียอด ระบบสดจึงไม่เขียนทับกัน */
    whyNot(day, room = "pharmacy") {
      if (day >= openDays() || state.days[day] || state.pending.some(x => dayOf(x.at) === day)) return "new";
      return day < dayOf(now() - KEEP_DAYS * 24 * HOUR) ? "old" : report.days[day]?.[room] ? "have" : "";
    },
    /** days: {วัน: {sum: ยอดจาก summarize, unsure, total: นาทีแบบไม่มีตัวตน}} */
    addDays(room, days) {
      const next = structuredClone(state), base = { ...report.days };
      for (const [d, x] of Object.entries(days)) {
        ((next.unsure ??= {})[d] ??= {})[room] = x.unsure;
        if (x.total.length) (next.total ??= {})[d] = x.total;
        base[d] = { ...base[d], [room]: x.sum };
      }
      commit(next); publish(base);
    },
    dropDays(room, days) {
      const next = structuredClone(state), base = { ...report.days };
      for (const d of days) {
        const { [room]: _, ...rest } = base[d] ?? {};
        if (Object.keys(rest).length) base[d] = rest; else delete base[d];
        delete next.unsure?.[d]?.[room]; delete next.total?.[d];
      }
      publish(base); commit(next);
    },
    check() { fs.accessSync(dir, fs.constants.R_OK | fs.constants.W_OK); },

    record(room, body) {
      const code = body?.code_value, hn = typeof code === "string" && HN.test(code) ? plainHn(code) : "", t = now();
      if (body?.code_type !== "hn" || !hn) return { http: 400, payload: { ok: false, status: "invalid_hn", saved: 0 } };
      const sent = parseThai(body.dispensed_at), at = sent === null || sent > t + SKEW ? t : sent;
      const sid = String(body.client_scan_id ?? "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40);
      // กล่องส่งรายการเดิมซ้ำเพราะไม่ได้รับคำตอบ: ตอบเหมือนเดิมและไม่แจ้งบนจอ
      if (sid && state.ids.some(x => x[0] === room && x[1] === sid)) return { http: 200, retry: true, payload: { ok: true, status: "saved", saved: 0 } };
      if ((seen.get(mark(room, hn)) || []).some(x => Math.abs(x - at) < REPEAT)) return { http: 200, payload: { ok: false, status: "already_dispensed", saved: 0 } };
      const next = structuredClone(state);
      if (sid) next.ids.push([room, sid, t + maxAge]);
      if (t - at >= maxAge) addTo(next.days, at, room, x => x.miss++); // เก่าเกินกำหนด: นับเป็นจับคู่ไม่ได้ ไม่เก็บ HN
      else next.pending.push({ id: randomUUID(), room, hn, at });
      commit(next);
      remember(room, hn, at);
      return { http: 201, payload: { ok: true, status: "saved", saved: 1 } };
    },

    /** results: [{id, wait: นาที, total: นาที} | {id, miss|bad|dup|amb: true, keys}] ลบ HN แล้วบันทึกผลพร้อมกัน */
    settle(results) {
      const t = now(), byId = new Map(results.map(r => [r.id, r])), next = structuredClone(state), left = [];
      for (const x of next.pending) {
        const r = byId.get(x.id) || (t - x.at >= maxAge ? { miss: true } : null);
        if (!r) { left.push(x); continue; }
        const day = dayOf(x.at);
        if (day >= openDays()) {
          const u = (next.unsure ??= {})[day] ??= {};
          u[x.room] ??= next.days[day]?.[x.room] ? -1 : 0; // วันที่มีผลจากวิธีเดิมปนอยู่ = บอกจำนวนที่ควรพักไว้ไม่ได้
          if (r.amb && u[x.room] >= 0) u[x.room]++;
          if (x.room === "pharmacy" && r.wait !== undefined && r.total !== undefined) { const list = (next.total ??= {})[day] ??= []; list.push(r.total); list.sort((a, b) => a - b); }
        }
        addTo(next.days, x.at, x.room, d => { if (r.amb) return; if (r.wait !== undefined) { d.w.push(r.wait); d.w.sort((a, b) => a - b); } else d[r.miss ? "miss" : r.bad ? "bad" : "dup"]++; });
      }
      const changed = left.length !== next.pending.length;
      next.pending = left;
      if (changed || Object.keys(next.days).some(d => d < openDays()) || Object.entries(next.total || {}).some(([d, list]) => stale(d, list))) commit(next);
      for (const r of results) for (const k of r.keys || []) used.set(mark(...k), t);
      for (const [k, v] of used) if (t - v > maxAge) used.delete(k);
      for (const [k, v] of seen) { const keep = v.filter(a => t - a < maxAge); keep.length ? seen.set(k, keep) : seen.delete(k); }
      publish();
    },
  };
}

const COLOR = { saved: "green", already_dispensed: "amber", invalid_hn: "amber", key_rejected: "red", error: "red" };
/** เหตุการณ์ให้จอหน้างาน: มีแค่สีกับประเภทเสียง อยู่ในแรม 50 รายการล่าสุด */
function createFeed(room, now) {
  let last = 0, events = [], fault = {};
  const boot = randomUUID();
  return {
    add(status, box = null) {
      const f = status + (box ?? "");
      if (COLOR[status] === "red") { if (now() - (fault[f] ?? -Infinity) < MIN) return; fault[f] = now(); }
      events = [...events, { id: ++last, color: COLOR[status], sound: room === "er" && status === "saved" ? "er_saved" : status, box }].slice(-50);
    },
    // only = จอนี้ผูกกับกล่องไหนบ้าง (ไม่ใส่ = ทั้งห้อง)
    since: (id, only) => ({ boot_id: boot, room, last_id: last, events: events.filter(e => e.id > id && (!only || only.has(e.box))).map(({ box, ...e }) => e) }),
  };
}

export const goodKey = k => /^[\x21-\x7e]{16,128}$/.test(k || "");
const digest = s => createHash("sha256").update(String(s || "")).digest();
export const readBody = (req, max = 16384) => new Promise((ok, fail) => {
  const parts = []; let size = 0;
  req.on("data", c => { size += c.length; if (size > max) { fail(new Error("too large")); req.pause(); } else parts.push(c); });
  req.on("end", () => { try { ok(JSON.parse(Buffer.concat(parts).toString("utf8"))); } catch { ok(null); } });
  req.on("error", fail); req.on("aborted", () => fail(new Error("aborted")));
});

/** boxes = ทะเบียนกล่อง (boxes.mjs) ตรวจก่อน ถ้ารหัสไม่อยู่ในทะเบียนจึงใช้ค่า RX_ และ ER_ จาก .env
 *  rooms: {pharmacy:{key, ips:[], screens:[]}, er:{...}} ห้องมาจาก IP ของกล่อง ไม่เชื่อชื่อจุดที่กล่องส่งมา */
export function createScanServer({ rooms, boxes = null, store, log = () => {}, degraded = () => false, now = Date.now }) {
  const feeds = Object.fromEntries(ROOMS.map(r => [r, createFeed(r, now)]));
  const warned = new Map(); // ห้อง -> เวลาที่เตือนเรื่อง IP ล่าสุด
  const server = http.createServer(async (req, res) => {
    const send = (code, body) => {
      if (res.headersSent || res.destroyed) return;
      const s = JSON.stringify(body);
      res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(s), "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", Connection: "close" });
      res.end(s);
    };
    const ip = (req.socket.remoteAddress || "").replace(/^::ffff:/, ""), url = new URL(req.url, "http://x"), route = `${req.method} ${url.pathname}`;
    if (route === "GET /api/notify") {
      const own = boxes?.screen(ip), mine = own ? own.rooms : Object.keys(rooms).filter(r => rooms[r].screens.includes(ip)), want = url.searchParams.get("room"), room = want ? mine.find(r => r === want) : mine[0];
      if (!room) return send(403, { ok: false });
      return send(200, feeds[room].since(Math.max(0, Number(url.searchParams.get("since")) || 0), own?.ids));
    }
    const sent = req.headers["x-scanner-key"], hit = sent ? boxes?.match(ip, sent) : null, envRoom = Object.keys(rooms).find(r => rooms[r].ips.includes(ip));
    const box = hit?.box ?? boxes?.at(ip), scanning = route === "POST /api/dispense";
    if (hit?.deny) boxes.fault(box, hit.deny, ip);
    if (!hit && !envRoom) {
      if (!box) boxes?.stranger(ip);
      else if (sent) boxes.fault(box, "key");
    }
    // กล่องทิ้งสแกนเมื่อได้ 403 แต่เก็บไว้ส่งใหม่เมื่อได้ 401 กล่องที่ยังไม่ผ่านทะเบียนจึงต้องได้ 401
    if (scanning && (hit ? hit.deny : !envRoom)) {
      const owner = box ? null : Object.keys(rooms).find(r => goodKey(rooms[r].key) && timingSafeEqual(digest(sent), digest(rooms[r].key))) ?? null;
      if (box) feeds[box.room].add("key_rejected", box.id);
      else if (owner) feeds[owner].add("key_rejected"); // กล่องใน .env ที่รหัสถูกแต่ IP เปลี่ยน
      if (!box && now() - (warned.get(owner) ?? -Infinity) >= MIN) { warned.set(owner, now()); log("scan_ip_rejected", { ip, room: owner }); }
      return send(401, { ok: false, reason: "scanner_key_rejected" });
    }
    if (hit ? hit.deny === "ip" : !envRoom && !box) return send(403, { ok: false, error: "IP นี้ไม่ได้รับอนุญาต" });
    const room = hit ? box.room : envRoom ?? box.room, key = hit || !envRoom ? sent || "x".repeat(16) : rooms[envRoom].key;
    const keyOk = hit ? !hit.deny : Boolean(envRoom) && goodKey(key) && timingSafeEqual(digest(sent), digest(key));
    if (route === "GET /health") return send(200, { mode: "scan_only", status: degraded() ? "degraded" : "ok" });
    if (route === "POST /api/scanner/check") {
      const reply = (code, result) => send(code, { check: "rx1", result });
      if (!goodKey(key)) return reply(503, "key_missing");
      if (!keyOk) return reply(401, "key_rejected");
      try { store.check(); } catch { return reply(503, "not_ready"); }
      return reply(200, "ready");
    }
    if (!scanning) return send(404, { ok: false });
    if (!keyOk) {
      feeds[room].add("key_rejected");
      return goodKey(key) ? send(401, { ok: false, reason: "scanner_key_rejected" }) : send(503, { ok: false, reason: "scanner_key_not_set" });
    }
    try {
      const r = store.record(room, await readBody(req));
      if (!r.retry) feeds[room].add(r.payload.status, hit && box.id);
      if (hit) boxes.ok(box);
      send(r.http, r.payload);
    } catch (e) { // ตอบ 503 ให้กล่องเก็บไว้แล้วส่งใหม่เอง
      log("scan_save_failed", { room, code: e.code || "UNKNOWN" });
      feeds[room].add("error", hit && box.id);
      if (hit) boxes.fault(box, "save");
      send(503, { ok: false, status: "error", saved: 0 });
    }
  });
  server.headersTimeout = 5000; server.requestTimeout = 10000; server.maxConnections = 100;
  return server;
}
