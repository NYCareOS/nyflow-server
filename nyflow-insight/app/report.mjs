// นิยามทุกตัวเลขของ NYFlow: SELECT ยอดรวมเท่านั้น ช่วงเวลา [from, to)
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
const mask = v => (v > 0 && v < 5 ? -1 : v); // ช่อง 1-4 ครั้งไม่ส่งเลขจริงออกไป
// ซ่อนกลุ่มเล็กทั้งหน้า: cells {ชื่อ: [ค่า, ลำดับที่ยอมซ่อนเพิ่ม]}, lines [[ยอดรวม, ...ส่วนย่อย]] คือยอดที่บวกลบกันได้
// ค่า null คือยอดที่ไม่แสดง, ลำดับ Infinity คือยอดที่คนดูรู้อยู่แล้วจึงซ่อนไม่ได้, ลำดับติดลบคือซ่อนแม้เป็น 0 ได้
// ช่อง 1-4 เป็น -1 ถ้ายังแก้สมการหาค่าได้ ซ่อนช่องอื่นเป็น -2 เพิ่มจนหาไม่ได้
export function protect(cells, lines) {
  const out = {};
  for (const k in cells) out[k] = cells[k][0] === null ? -3 : mask(cells[k][0]);
  for (;;) {
    const rows = lines.map(l => new Map(l.map((k, i) => [k, i ? 1 : -1]).filter(([k]) => out[k] < 0))).filter(m => m.size);
    for (let i = 0; i < rows.length; i++) {
      if (!rows[i].size) continue;
      const [key, v] = rows[i].entries().next().value;
      for (const [k, x] of rows[i]) rows[i].set(k, x / v);
      rows.forEach((m, j) => {
        const f = j !== i && m.get(key);
        if (f) for (const [k, x] of rows[i]) { const y = (m.get(k) ?? 0) - f * x; Math.abs(y) < 1e-9 ? m.delete(k) : m.set(k, y); }
      });
    }
    const near = new Set(rows.filter(m => m.size === 1).map(m => m.keys().next().value).filter(k => out[k] === -1));
    // หาช่องที่จะซ่อนเพิ่มจากสมการที่ติดกันก่อน ถ้าไม่มีค่อยขยายไปสมการถัดไป
    let pick = null;
    for (let size = 0; !pick && near.size > size;) {
      size = near.size;
      // ยอดที่ไม่แสดงเป็นแค่ตัวเชื่อมสมการ ให้มองทะลุไปอีกฝั่งก่อนเลือก
      for (let n = -1; n < near.size;) {
        n = near.size;
        lines.filter(l => l.some(k => near.has(k))).flat().forEach(k => out[k] === -3 && near.add(k));
      }
      const touch = lines.filter(l => l.some(k => near.has(k))).flat();
      for (const k of touch) {
        if ((out[k] > 0 || (out[k] === 0 && cells[k][1] < 0)) && cells[k][1] < Infinity && (!pick || (cells[k][1] - cells[pick][1] || cells[k][0] - cells[pick][0]) < 0)) pick = k;
        if (out[k] < 0) near.add(k);
      }
    }
    if (!pick) return out;
    out[pick] = -2;
  }
}
const sum = a => a.reduce((x, y) => x + y, 0);
export const addDays = (d, n) => new Date(Date.parse(d + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);

/** q(sql, params) ต้องโยน error ที่ fatal=true เมื่อการเชื่อมต่อหลุด ส่วนอื่นถือว่าขาดเฉพาะข้อนั้น */
export async function buildReport(q, from, to, wards, onSkip = () => {}) {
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
  for (const x of r.visits) {
    const n = Number(x.n);
    for (const k of ["all", ORDER.includes(x.c) ? x.c : "other"]) { g[k].n += n; g[k].day[days.indexOf(x.d)] += n; g[k].hr[x.h] += n; }
  }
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
  const checks = [out && sum(Object.values(out).flat()) === raw.all, appt && sum(appt.map(x => x[1])) === raw.all, er && sum(er.flatMap(x => x.slice(1))) === raw.er];
  // จากตรงนี้ไปส่งออกเฉพาะเลขที่ซ่อนกลุ่มเล็กแล้ว
  const wait = r.wait && bands(r.wait, 5), small = x => x && { v: mask(x.v), r: mask(x.r), t: mask(x.t) };
  const cells = {}, lines = [], put = (k, v, p = 0) => { cells[k] = [v, p]; return k; };
  const row = (total, name, a, p) => lines.push([total, ...a.map((v, i) => put(`${name}.${i}`, v, p))]);
  const ids = clin.slice(1).map(c => c.id), units = k => [`all.${k}`, ...ids.map(i => `${i}.${k}`)];
  for (const c of clin) {
    const p = c.id === "all" ? 2 : 0;
    put(`${c.id}.n`, c.n, p ? 3 : c.id === "10100" || c.id === "20100" ? 2 : 1);
    row(`${c.id}.n`, `${c.id}.day`, c.day, p); row(`${c.id}.n`, `${c.id}.hr`, c.hr, p);
  }
  lines.push(units("n"), ...days.map((_, i) => units(`day.${i}`)), ...clin[0].hr.map((_, i) => units(`hr.${i}`)));
  if (wait) row(put("wait.n", sum(wait), 1), "wait", wait);
  if (out) {
    for (const [k, a] of Object.entries(out)) row(put(`out.${k}.n`, sum(a), 1), `out.${k}`, a);
    lines.push(["out.OPD.n", "10100.n"], ["out.ER.n", "20100.n"], ["out.OTHER.n", ...ids.filter(i => i !== "10100" && i !== "20100").map(i => `${i}.n`)]);
  }
  if (er) {
    er.forEach(([, ...a], i) => row(put(`er.${i}.n`, sum(a), 1), `er.${i}`, a));
    const band = (...b) => er.flatMap((_, i) => b.map(j => `er.${i}.${j}`)), in15 = sum(er.map(x => x[1] + x[2]));
    lines.push(["20100.n", ...er.map((_, i) => `er.${i}.n`)], ["20100.n", put("er15.0", in15, 1), put("er15.1", raw.er - in15, 1)], ["er15.0", ...band(0, 1)], ["er15.1", ...band(2, 3)]);
  }
  if (appt) {
    put("appt.n", sum(appt.map(x => x[0])), 1);
    appt.forEach(([a, n], i) => row(`all.day.${i}`, `appt.${i}`, [a, n - a]));
    lines.push(["appt.n", ...appt.map((_, i) => `appt.${i}.0`)]);
  }
  if (ward) {
    // ยอดต้นช่วง (อีกหน้าหนึ่งแสดงอยู่) + รับใหม่ = ยอดปลายช่วง + จำหน่าย
    ward.rows.forEach(([, n, , a, d], i) => {
      put(`w.${i}.n`, n, 1); put(`w.${i}.a`, a, -1); put(`w.${i}.d`, d, -1); put(`w.${i}.s`, ward.start[i], Infinity); put(`w.${i}.t`, null, Infinity);
      lines.push([`w.${i}.t`, `w.${i}.s`, `w.${i}.a`], [`w.${i}.t`, `w.${i}.n`, `w.${i}.d`]);
    });
    const beds = ward.rows.flatMap((w, i) => w[2] ? [i] : []);
    lines.push([put("w.used", sum(beds.map(i => ward.rows[i][1])), -2), ...beds.map(i => `w.${i}.n`)],
      [put("w.usedStart", sum(beds.map(i => ward.start[i])), Infinity), ...beds.map(i => `w.${i}.s`)]);
  }
  const dent = one("dent");
  if (dent) lines.push(["40100.n", put("dent.v", dent.v, 1)]);
  const safe = protect(cells, lines), get = (k, n) => Array.from({ length: n }, (_, i) => safe[`${k}.${i}`]);
  return {
    total: { wait: wait && safe["wait.n"], appt: appt && safe["appt.n"] },
    er15: er && get("er15", 2),
    from, until: addDays(to, -1), days, wait: wait && get("wait", 5),
    clin: clin.map(c => ({ id: c.id, label: c.label, n: safe[`${c.id}.n`], day: get(`${c.id}.day`, days.length), hr: get(`${c.id}.hr`, 24) })),
    out: out && Object.fromEntries(Object.keys(out).map(k => [k, get(`out.${k}`, 5)])),
    er: er && er.map(([k], i) => [k, safe[`er.${i}.n`], ...get(`er.${i}`, 4)]),
    appt: appt && appt.map((_, i) => [safe[`all.day.${i}`], ...get(`appt.${i}`, 2)]),
    lab: small(one("lab")), xr: small(one("xr")), img: small(one("img")), rx: small(one("rx")), cash: small(one("cash")),
    dent: dent && { ...small(dent), v: safe["dent.v"] },
    ward: ward && { used: safe["w.used"], none: mask(ward.none), noneOld: mask(ward.noneOld), other: mask(ward.other),
      rows: ward.rows.map(([label, , beds], i) => [label, safe[`w.${i}.n`], beds, safe[`w.${i}.a`], safe[`w.${i}.d`]]) },
    missing, balanced: checks.includes(false) ? false : checks.some(x => x !== true) ? null : true, // null = มีข้อที่ตรวจไม่ได้ ห้ามถือว่าตรง
  };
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
