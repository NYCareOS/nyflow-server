// นิยามทุกตัวเลขของ NYFlow: SELECT ยอดรวมเท่านั้น ช่วงเวลา [from, to)
import { Suppressor } from "./suppress.mjs";
import { monthWards } from "./ward-months.mjs";
const HM = c => `(${c} REGEXP '^ *[0-9]{1,4} *$' AND CAST(${c} AS UNSIGNED) BETWEEN 1 AND 2359 AND MOD(CAST(${c} AS UNSIGNED),100)<60)`;
const IN = "o.vstdttm>=? AND o.vstdttm<?";
const V = `(SELECT DISTINCT o.vn FROM ovst o WHERE ${IN} AND o.vn IS NOT NULL AND TRIM(o.vn) NOT IN ('','0')) v`;
const CLN = "LOWER(TRIM(o.cln))";

const SQL = {
  visits: `SELECT DATE_FORMAT(o.vstdttm,'%Y-%m-%d') d, HOUR(o.vstdttm) h, ${CLN} c, COUNT(*) n FROM ovst o WHERE ${IN} GROUP BY 1,2,3`,
  // ovstost: 0 ยังไม่จำหน่าย, 1 กลับบ้าน, 3 ส่งต่อ, 4 นอน รพ.
  out: `SELECT CASE ${CLN} WHEN '10100' THEN 'OPD' WHEN '20100' THEN 'ER' ELSE 'OTHER' END g, COALESCE(o.ovstost,0) s, COUNT(*) n FROM ovst o WHERE ${IN} GROUP BY 1,2`,
  // จุด 45 (OPD) เป็นจุดเดียวที่ Q4U มีเวลาเริ่ม
  wait: `SELECT CASE WHEN q.datestart IS NULL OR q.datestart<'1000-01-01' THEN 4
    WHEN q.datestart<q.date_create THEN 9
    WHEN TIMESTAMPDIFF(SECOND,q.date_create,q.datestart)<600 THEN 0
    WHEN TIMESTAMPDIFF(SECOND,q.date_create,q.datestart)<1800 THEN 1
    WHEN TIMESTAMPDIFF(SECOND,q.date_create,q.datestart)<3600 THEN 2 ELSE 3 END b, COUNT(*) n
   FROM q4u_queue q WHERE q.date_create>=? AND q.date_create<? AND q.service_point_id=45 AND q.is_cancel='N'
    AND (q.cancelled_at IS NULL OR q.cancelled_at<'1000-01-01') GROUP BY 1`,
  // ลงทะเบียน (ตัดวินาที) ถึงบันทึกพยาบาลครั้งแรก ยังไม่ใช่เวลารอคัดกรอง
  er: `SELECT lv, CASE WHEN m IS NULL OR m<0 THEN 3 WHEN m<=5 THEN 0 WHEN m<=15 THEN 1 ELSE 2 END b, COUNT(*) n FROM (
    SELECT COALESCE((SELECT MIN(NULLIF(TRIM(t.triage),'')) FROM optriage t WHERE t.vn=o.vn),'-') lv,
     TIMESTAMPDIFF(MINUTE,DATE_SUB(o.vstdttm,INTERVAL SECOND(o.vstdttm) SECOND),
      (SELECT MIN(d.srvdttm) FROM ovstdr d WHERE d.vn=o.vn AND LENGTH(TRIM(d.dct))=4 AND d.srvdttm>='1000-01-01')) m
    FROM ovst o WHERE ${IN} AND ${CLN}='20100') e GROUP BY 1,2`,
  appt: `SELECT d, SUM(a) a, COUNT(*) n FROM (SELECT DATE_FORMAT(o.vstdttm,'%Y-%m-%d') d,
     EXISTS(SELECT 1 FROM oapp p WHERE p.hn=o.hn AND p.fudate=DATE(o.vstdttm) AND p.vstdate<p.fudate) a
    FROM ovst o WHERE ${IN}) x GROUP BY 1`,
  admit: `SELECT TRIM(i.ward) w, COUNT(*) n FROM ipt i WHERE i.rgtdate>=? AND i.rgtdate<? GROUP BY 1`,
  disch: `SELECT TRIM(i.ward) w, COUNT(*) n FROM ipt i WHERE i.dchdate>=? AND i.dchdate<? GROUP BY 1`,
  census: `SELECT TRIM(i.ward) w, COUNT(*) n, SUM(DATEDIFF(?,i.rgtdate)>31) old FROM ipt i WHERE i.rgtdate>='1000-01-01' AND i.rgtdate<?
    AND (i.dchdate IS NULL OR i.dchdate<'1000-01-01' OR i.dchdate>=?) GROUP BY 1`,
  get start() { return this.census; },
  lab: `SELECT COUNT(DISTINCT a.vn) v, COUNT(DISTINCT a.ln) r, COUNT(DISTINCT CASE WHEN ${HM("a.approvetime")} THEN a.ln END) t FROM ${V} JOIN lbbk a ON a.vn=v.vn`,
  xr: `SELECT COUNT(DISTINCT a.vn) v, COUNT(*) r FROM ${V} JOIN xryrqt a ON a.vn=v.vn`,
  img: `SELECT COUNT(DISTINCT a.vn) v, COUNT(*) r, COUNT(CASE WHEN ${HM("a.xrytime")} THEN 1 END) t FROM ${V} JOIN xryrgt a ON a.vn=v.vn`,
  rx: `SELECT COUNT(DISTINCT p.vn) v, COUNT(*) r, COUNT(DISTINCT CASE WHEN TRIM(p.prscno) NOT IN ('','0') AND EXISTS
     (SELECT 1 FROM prscpoint f WHERE f.prscno=p.prscno AND f.prtdttm>='1000-01-01') THEN p.vn END) t FROM ${V} JOIN prsc p ON p.vn=v.vn`,
  cash: `SELECT COUNT(DISTINCT a.vn) v, COUNT(*) r, COUNT(CASE WHEN ${HM("a.rcpttime")} THEN 1 END) t FROM ${V} JOIN rcpt a ON a.vn=v.vn`,
  dent: `SELECT COUNT(DISTINCT o.vn) v, COUNT(DISTINCT x.id) r, COUNT(DISTINCT CASE WHEN ${HM("x.dtxtime")} THEN o.vn END) t
    FROM ovst o LEFT JOIN dt d ON d.vn=o.vn LEFT JOIN dtdx x ON x.dn=d.dn WHERE ${IN} AND ${CLN}='40100'`,
};
export const LATEST = `SELECT DATE_FORMAT(GREATEST(
   COALESCE((SELECT MAX(o.vstdttm) FROM ovst o WHERE ${IN}),'1000-01-01'),
   COALESCE((SELECT MAX(d.srvdttm) FROM ovst o JOIN ovstdr d ON d.vn=o.vn WHERE ${IN} AND d.srvdttm<?),'1000-01-01')),'%Y-%m-%d %H:%i') t`;

const CLINICS = { 10100: "OPD ทั่วไป", 20100: "ฉุกเฉิน ER", z0200: "หน่วยไตเทียม", 40100: "ทันตกรรม", c0100: "คลินิกพิเศษ NCD", z0300: "Wellness Center", x0100: "สุขภาพจิต", u0100: "คลินิก U/S", a0100: "กายภาพบำบัด" };
const ORDER = ["10100", "20100", "z0200", "40100", "c0100", "z0300", "x0100", "u0100", "a0100"];
const sum = a => a.reduce((x, y) => x + y, 0);
export const addDays = (d, n) => new Date(Date.parse(d + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);

/** q(sql, params) ต้องโยน error ที่ fatal=true เมื่อการเชื่อมต่อหลุด ส่วนอื่นถือว่าขาดเฉพาะข้อนั้น
 *  before: รายงานของช่วงที่จบก่อน from พอดี ซึ่งแสดงอยู่อีกแท็บ (ผู้ป่วยในสิ้นช่วงนั้น = ต้นช่วงนี้ คนดูจึงรู้แล้ว)
 *  chained: รายงานรายสัปดาห์และรายเดือน คนดูมีของช่วงก่อนหรือช่วงหลังมาเทียบได้เสมอ ดู ward-months.mjs */
export async function buildReportWithFull(q, from, to, wards, onSkip = () => {}, before = null, chained = false) {
  const r = {}, missing = [];
  for (const [k, sql] of Object.entries(SQL)) {
    try {
      r[k] = await q(sql, k === "census" ? [to, to, to] : k === "start" ? [from, from, from] : [from, to]);
    } catch (e) {
      if (e.fatal || k === "visits") throw e;
      r[k] = null; missing.push(k); onSkip(k, e);
    }
  }
  const days = [];
  for (let d = from; d < to; d = addDays(d, 1)) days.push(d);
  const blank = () => ({ n: 0, day: days.map(() => 0), hr: Array(24).fill(0) });
  const g = { all: blank(), other: blank() };
  ORDER.forEach(c => (g[c] = blank()));
  let outOfRange = 0;
  for (const x of r.visits) {
    const n = Number(x.n), di = days.indexOf(x.d), hi = Number(x.h);
    if (di < 0 || !Number.isInteger(hi) || hi < 0 || hi > 23) { outOfRange += n; continue; }
    for (const k of ["all", ORDER.includes(x.c) ? x.c : "other"]) { g[k].n += n; g[k].day[di] += n; g[k].hr[hi] += n; }
  }
  if (outOfRange > 0) onSkip("day_range", { code: "OUT_OF_RANGE" });
  const raw = { all: g.all.n, opd: g["10100"].n, er: g["20100"].n };
  const clin = [["all", "ทุกหน่วย"], ...ORDER.map(c => [c, CLINICS[c]]), ["other", "หน่วยอื่นรวมกัน"]]
    .map(([id, label]) => ({ id, label, n: g[id].n, day: g[id].day, hr: g[id].hr }));

  const bands = (rows, size) => { const a = Array(size).fill(0); rows.forEach(x => { if (x.b < size) a[x.b] += Number(x.n); }); return a; };
  let out = null;
  if (r.out) {
    out = { OPD: [0, 0, 0, 0, 0], ER: [0, 0, 0, 0, 0], OTHER: [0, 0, 0, 0, 0] };
    for (const x of r.out) out[x.g][{ 1: 0, 4: 1, 3: 2, 0: 3 }[Number(x.s)] ?? 4] += Number(x.n);
  }
  const lv = x => ({ 1: "1-2", 2: "1-2", 3: "3", 4: "4", 5: "5" })[x.lv] ?? "-";
  const er = r.er && ["1-2", "3", "4", "5", "-"].map(k => [k, ...bands(r.er.filter(x => lv(x) === k), 4)]);
  const appt = r.appt && days.map(d => { const x = r.appt.find(y => y.d === d); return x ? [Number(x.a), Number(x.n)] : [0, 0]; });
  let ward = null;
  if (r.admit && r.disch && r.census && r.start) {
    const get = (rows, f) => sum(rows.filter(f).map(x => Number(x.n))), known = new Set(wards.map(w => w.code));
    const is = c => x => x.w === c, none = x => x.w === null || x.w === "", other = x => !none(x) && !known.has(x.w);
    ward = {
      rows: wards.map(w => [w.label, get(r.census, is(w.code)), w.beds, get(r.admit, is(w.code)), get(r.disch, is(w.code))]),
      start: wards.map(w => get(r.start, is(w.code))),
      none: get(r.census, none), noneOld: sum(r.census.filter(none).map(x => Number(x.old))), other: get(r.census, other),
    };
  }
  const one = k => r[k] && { v: Number(r[k][0].v), r: Number(r[k][0].r), t: Number(r[k][0].t ?? 0) };
  // ยอดต้องกระทบกัน ถ้าไม่ตรงหน้าเว็บจะเตือน
  const checks = [outOfRange === 0, out && sum(Object.values(out).flat()) === raw.all, appt && sum(appt.map(x => x[1])) === raw.all, er && sum(er.flatMap(x => x.slice(1))) === raw.er];
  // จากตรงนี้ไปส่งออกเฉพาะเลขที่ซ่อนกลุ่มเล็กแล้ว: กลุ่ม 1-4 ทุกช่องต้องมีจำนวนอื่นที่เป็นไปได้โดยทุกเลขที่แสดงยังเหมือนเดิม
  // put: ช่องที่แสดง เลข pri น้อยยอมซ่อนก่อน, S.cell ที่ไม่มี pri: ไม่แสดง แต่คำนวณได้จากช่องอื่นจึงต้องปกป้องด้วย
  const S = new Suppressor(), wait = r.wait && bands(r.wait, 5), put = (k, v, pri = 0) => S.cell(k, v, { pri });
  // แต่ละส่วนดึงคนละคำสั่ง ยอดจึงอาจเหลื่อมกันได้ ใช้เฉพาะผลต่างของแต่ละบรรทัด
  const line = (total, ...parts) => S.line(total, parts, false);
  const row = (total, name, a, pri) => line(total, ...a.map((v, i) => put(`${name}.${i}`, v, pri)));
  const ids = clin.slice(1).map(c => c.id), units = k => line(`all.${k}`, ...ids.map(i => `${i}.${k}`));
  for (const c of clin) {
    const p = c.id === "all" ? 4 : 0;
    put(`${c.id}.n`, c.n, p ? 7 : c.id === "10100" || c.id === "20100" ? 5 : 2);
    row(`${c.id}.n`, `${c.id}.day`, c.day, p); row(`${c.id}.n`, `${c.id}.hr`, c.hr, p);
  }
  units("n"); days.forEach((_, i) => units(`day.${i}`)); clin[0].hr.forEach((_, i) => units(`hr.${i}`));
  if (wait) row(put("wait.n", sum(wait), 2), "wait", wait, 1);
  if (out) {
    row("10100.n", "out.OPD", out.OPD, 1); row("20100.n", "out.ER", out.ER, 1);
    row(S.cell("out.OTHER.n", sum(out.OTHER)), "out.OTHER", out.OTHER, 1);
    line("out.OTHER.n", ...ids.filter(i => i !== "10100" && i !== "20100").map(i => `${i}.n`));
  }
  const erIn15 = er && sum(er.map(x => x[1] + x[2]));
  if (er) {
    er.forEach(([, ...a], i) => row(put(`er.${i}.n`, sum(a), 2), `er.${i}`, a, 1));
    const band = (...b) => er.flatMap((_, i) => b.map(j => `er.${i}.${j}`));
    line("20100.n", ...er.map((_, i) => `er.${i}.n`)); row("20100.n", "er15", [erIn15, raw.er - erIn15], 2);
    line("er15.0", ...band(0, 1)); line("er15.1", ...band(2, 3));
  }
  if (appt) {
    put("appt.n", sum(appt.map(x => x[0])), 3);
    appt.forEach(([a, n], i) => row(`all.day.${i}`, `appt.${i}`, [a, n - a], 1));
    line("appt.n", ...appt.map((_, i) => `appt.${i}.0`));
  }
  // บางส่วนของยอด: ส่วนที่เหลือก็เป็นกลุ่มที่ลบหาได้ (free = แค่กันไม่ให้ส่วนย่อยเกินยอด)
  let withinMismatch = false;
  const within = (total, part, free) => {
    const n = S.cells.get(total).v - S.cells.get(part).v;
    if (n >= 0) line(total, part, S.cell(`${total}-${part}`, n, { free }));
    else { withinMismatch = true; onSkip("within_overflow", { code: "PART_GT_TOTAL" }); }
  };
  const bed = (k, v, pri = 0) => S.cell(k, v, { any: true, pri });
  const beds = ward ? ward.rows.flatMap((w, i) => w[2] ? [i] : []) : [];
  const months = ward && chained ? await monthWards({ start: ward.start, end: ward.rows.map(w => w[1]), admit: ward.rows.map(w => w[3]), disch: ward.rows.map(w => w[4]), beds }) : null;
  if (ward && !months) {
    // ยอดต้นช่วง + รับใหม่ = ยอดปลายช่วง + จำหน่าย
    const old = before?.ward && before.until === addDays(from, -1) ? before.ward : null;
    const seen = (k, v, code) => S.cell(k, v, code === undefined ? { any: true } : { any: true, known: code });
    ward.rows.forEach(([, n, , a, d], i) => {
      const k = `w.${i}`;
      bed(`${k}.n`, n, 2); bed(`${k}.a`, a); bed(`${k}.d`, d); seen(`${k}.s`, ward.start[i], old?.rows.find(w => w[0] === ward.rows[i][0])?.[1]); seen(`${k}.t`, n + d);
      line(`${k}.t`, `${k}.s`, `${k}.a`); line(`${k}.t`, `${k}.n`, `${k}.d`);
    });
    line(bed("w.used", sum(beds.map(i => ward.rows[i][1])), 3), ...beds.map(i => `w.${i}.n`));
    if (old) line(seen("w.usedStart", sum(beds.map(i => ward.start[i])), old.used), ...beds.map(i => `w.${i}.s`));
  }
  if (ward) {
    bed("w.none", ward.none, 1); bed("w.noneOld", ward.noneOld); bed("w.other", ward.other); within("w.none", "w.noneOld");
  }
  const sharedRaw = {};
  for (const k of ["lab", "xr", "img", "rx", "cash", "dent"]) {
    const x = one(k);
    sharedRaw[k] = x;
    if (!x) continue;
    put(`${k}.v`, x.v, 3); put(`${k}.r`, x.r, 3); put(`${k}.t`, x.t, 1);
    within("all.n", `${k}.v`, true);
    if (k === "dent") line("40100.n", "dent.v"); else within(`${k}.r`, `${k}.v`, true);
    if (k !== "xr") within(`${k}.${k === "rx" || k === "dent" ? "v" : "r"}`, `${k}.t`); // rx, dent นับความคืบหน้าเป็นครั้งที่มา ที่เหลือนับเป็นรายการ
  }
  if (withinMismatch) checks.push(false);
  const balanced = checks.includes(false) ? false : checks.some(x => x !== true) ? null : true; // null = มีข้อที่ตรวจไม่ได้ ห้ามถือว่าตรง
  const empty = raw.all === 0;
  await S.secure();
  const safe = k => S.out(k), get = (k, n) => Array.from({ length: n }, (_, i) => safe(`${k}.${i}`));
  const shared = k => r[k] && { v: safe(`${k}.v`), r: safe(`${k}.r`), t: safe(`${k}.t`) };
  const until = addDays(to, -1);
  const masked = {
    total: { wait: wait && safe("wait.n"), appt: appt && safe("appt.n") },
    er15: er && get("er15", 2),
    from, until, days, wait: wait && get("wait", 5),
    clin: clin.map(c => ({ id: c.id, label: c.label, n: safe(`${c.id}.n`), day: get(`${c.id}.day`, days.length), hr: get(`${c.id}.hr`, 24) })),
    out: out && Object.fromEntries(Object.keys(out).map(k => [k, get(`out.${k}`, 5)])),
    er: er && er.map(([k], i) => [k, safe(`er.${i}.n`), ...get(`er.${i}`, 4)]),
    appt: appt && appt.map((_, i) => [safe(`all.day.${i}`), ...get(`appt.${i}`, 2)]),
    lab: shared("lab"), xr: shared("xr"), img: shared("img"), rx: shared("rx"), cash: shared("cash"), dent: shared("dent"),
    ward: ward && { used: months ? months.used : safe("w.used"), none: safe("w.none"), noneOld: safe("w.noneOld"), other: safe("w.other"),
      rows: ward.rows.map(([label, , beds], i) => months ? [label, months.n[i], beds, months.admit[i], months.disch[i]] : [label, safe(`w.${i}.n`), beds, safe(`w.${i}.a`), safe(`w.${i}.d`)]) },
    missing, balanced, empty,
  };
  const full = {
    total: { wait: wait && sum(wait), appt: appt && sum(appt.map(x => x[0])) },
    er15: er && [erIn15, Math.max(0, raw.er - erIn15)],
    from, until, days, wait: wait && [...wait],
    clin: clin.map(c => ({ id: c.id, label: c.label, n: c.n, day: [...c.day], hr: [...c.hr] })),
    out: out && Object.fromEntries(Object.keys(out).map(k => [k, [...out[k]]])),
    er: er && er.map(([k, ...a]) => [k, sum(a), ...a]),
    appt: appt && appt.map(([a, n], i) => [g.all.day[i], a, Math.max(0, n - a)]),
    lab: sharedRaw.lab, xr: sharedRaw.xr, img: sharedRaw.img, rx: sharedRaw.rx, cash: sharedRaw.cash, dent: sharedRaw.dent,
    ward: ward && { used: sum(beds.map(i => ward.rows[i][1])), none: ward.none, noneOld: ward.noneOld, other: ward.other,
      rows: ward.rows.map(([label, n, cap, a, d]) => [label, n, cap, a, d]) },
    missing: [...missing], balanced, empty, full: true, rounded: false, dayRounded: false,
  };
  return { masked, full };
}

export async function buildReport(q, from, to, wards, onSkip = () => {}, before = null, chained = false) {
  return (await buildReportWithFull(q, from, to, wards, onSkip, before, chained)).masked;
}

/** ด่านสุดท้ายก่อนเก็บหรือส่งออก: ยอมเฉพาะจำนวนเต็มขนาดเล็ก วันเวลา และคำที่ระบบกำหนดเองเท่านั้น */
export function assertAggregate(node, words, path = "report") {
  if (node === null || typeof node === "boolean") return;
  if (typeof node === "number") { if (Number.isInteger(node) && Math.abs(node) < 1e6) return; }
  else if (typeof node === "string") { if (words.has(node) || /^\d{4}-\d\d-\d\d( \d\d:\d\d)?$/.test(node)) return; }
  else if (Array.isArray(node)) return node.forEach((x, i) => assertAggregate(x, words, `${path}[${i}]`));
  else if (typeof node === "object") return Object.entries(node).forEach(([k, v]) => assertAggregate(v, words, `${path}.${k}`));
  throw Object.assign(new Error(`blocked at ${path}`), { code: "PRIVACY_GATE" });
}
export const wordsFor = wards => new Set([...Object.values(CLINICS), ...ORDER, "all", "ทุกหน่วย", "other", "หน่วยอื่นรวมกัน", "1-2", "3", "4", "5", "-", ...Object.keys(SQL), ...wards.map(w => w.label)]);
