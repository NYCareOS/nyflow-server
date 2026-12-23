// NYFlow Journey: คำนวณยอดรวมเส้นทางผู้ป่วย (Zero-PII)
// กติกาหลัก (architecture-v2.md):
// 1. ตัวชี้วัดเวลารอชุดเดียว: Median (P50), IQR (P25-P75), P80 (ไม่ใช้ P90/P95)
// 2. ซ่อนกลุ่มเล็ก n < 5 ทุกมุมมอง (n = -1 และค่าเปอร์เซ็นไทล์ทั้งหมดเป็น null)
// 3. ห้ามเก็บหรือส่งออก HN, VN หรือข้อความดิบจากฐานข้อมูล (ผ่าน assertAggregate เสมอ)
// 2.1 ยอดที่บวกลบกันได้ซ่อนพร้อมกันทั้งชุด รวมกับยอดที่หน้า /details แสดงแล้ว (suppress.mjs)
// 4. ติดป้ายความน่าเชื่อถือของเวลา: แยกแล็บ 0-4 น. กับ >=5 น., เตือน ER คีย์ย้อนหลัง

import { Suppressor } from "./suppress.mjs";

const CLN_EXPR = "LOWER(TRIM(o.cln))";
const IN_RANGE = "o.vstdttm>=? AND o.vstdttm<?";

export const JOURNEY_CLINICS = [
  ["all", "ทุกหน่วย"],
  ["10100", "OPD ทั่วไป"],
  ["c0100", "คลินิกพิเศษ NCD"],
  ["20100", "ฉุกเฉิน ER"],
  ["other", "หน่วยอื่นรวมกัน"],
];
const KNOWN_CLINICS = new Set(["10100", "c0100", "20100"]);
const ROUTES = ["no_dx", "lab_only", "xr_only", "lab_xr"];
const BANDS = ["before08", "08_10", "10_12", "after12"];

export const JOURNEY_WORDS = new Set([
  ...JOURNEY_CLINICS.flat(),
  ...ROUTES,
  ...BANDS,
  "home", "admit", "refer", "open", "other",
  "lab_only_delta", "post_lab_wait", "peak_hour", "reg_to_rx",
  "nrxtime", "drxtime", "lbbk_dates", "xryrqt_rqttime",
]);

/** แปลงค่า HHMM (int(4) เช่น 830 หรือ varchar เช่น "0830", "08:30") เป็นนาทีตั้งแต่ 00:00 น. (0..1439) หรือ null */
export function parseHHMM(val) {
  if (val === null || val === undefined) return null;
  const s = String(val).trim();
  if (!s || s === "0" || s === "0000" || s === "00:00") return null;
  let hh, mm;
  const colon = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(s);
  if (colon) {
    hh = Number(colon[1]);
    mm = Number(colon[2]);
  } else if (/^\d{1,4}$/.test(s)) {
    const n = Number(s);
    if (n <= 0 || n > 2359) return null;
    hh = Math.floor(n / 100);
    mm = n % 100;
  } else {
    return null;
  }
  if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
  return hh * 60 + mm;
}

/** แปลงวันที่ 'YYYY-MM-DD' หรือ Date เป็นจำนวนวัน (UTC epoch days) หรือ null */
function parseDay(val) {
  if (!val) return null;
  const s = val instanceof Date ? val.toISOString().slice(0, 10) : String(val).trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || s < "1900-01-01") return null;
  const ms = Date.parse(s + "T00:00:00Z");
  return Number.isNaN(ms) ? null : Math.floor(ms / 864e5);
}

/** แปลง 'YYYY-MM-DD HH:MM(:SS)' หรือ Date เป็นนาที (UTC-neutral) หรือ null */
export function parseDateTimeMin(val) {
  if (!val) return null;
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? null : Math.floor(val.getTime() / 6e4);
  const s = String(val).trim();
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})/.exec(s);
  if (!m || m[1] < "1900-01-01") return null;
  const day = parseDay(m[1]);
  if (day === null) return null;
  const hh = Number(m[2]), mm = Number(m[3]);
  if (hh > 23 || mm > 59) return null;
  return day * 1440 + hh * 60 + mm;
}

/**
 * คำนวณส่วนต่างเป็นนาทีจากค่านาทีตั้งแต่ 00:00 น. (0..1439) ที่แปลงแล้ว
 * - รองรับทั้งคู่ (date + min) และกรณีวันเดียวกัน (อนุญาตข้ามเที่ยงคืนได้ไม่เกิน 360 นาทีเมื่อเริ่ม >= 18:00 และจบ <= 06:00)
 * - คืน null หากเวลาไม่ครบ ติดลบ หรือเกิน maxMin (ค่าเริ่มต้น 480 นาที = 8 ชม.)
 */
export function diffParsedMinutes(startDay, sm, endDay, em, maxMin = 480) {
  if (sm === null || em === null || !Number.isInteger(sm) || !Number.isInteger(em)) return null;
  const sd = parseDay(startDay);
  const ed = parseDay(endDay);
  let diff;
  if (sd !== null && ed !== null) {
    diff = (ed - sd) * 1440 + (em - sm);
  } else {
    diff = em - sm;
    if (diff < 0 && sm >= 18 * 60 && em <= 6 * 60 && diff + 1440 <= 360) {
      diff += 1440;
    }
  }
  return diff >= 0 && diff <= maxMin ? diff : null;
}

/** คำนวณส่วนต่างเป็นนาทีจากค่า HHMM ดิบ (`int(4)` หรือ `varchar(4)`) โดยแปลงผ่าน parseHHMM เสมอ */
export function diffMinutes(startDay, startHHMM, endDay, endHHMM, maxMin = 480) {
  return diffParsedMinutes(startDay, parseHHMM(startHHMM), endDay, parseHHMM(endHHMM), maxMin);
}

/** เปอร์เซ็นไทล์แบบ linear interpolation (คืนค่าจำนวนเต็มนาที) */
function percentile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  const val = lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
  return Math.round(val);
}

/** คำนวณชุดตัวชี้วัดมาตรฐาน Median / P25 / P75 / IQR / P80 พร้อมซ่อนกลุ่มเล็ก n < 5 */
export function statsOf(values) {
  const clean = values.filter(v => Number.isFinite(v) && v >= 0 && v < 1e5);
  const n = clean.length;
  if (n === 0) return { n: 0, med: null, p25: null, p75: null, iqr: null, p80: null };
  if (n < 5) return { n: -1, med: null, p25: null, p75: null, iqr: null, p80: null };
  clean.sort((a, b) => a - b);
  const p25 = percentile(clean, 0.25);
  const med = percentile(clean, 0.50);
  const p75 = percentile(clean, 0.75);
  const p80 = percentile(clean, 0.80);
  return { n, med, p25, p75, iqr: p75 - p25, p80 };
}

export function bandOfHour(hour) {
  if (hour < 8) return "before08";
  if (hour < 10) return "08_10";
  if (hour < 12) return "10_12";
  return "after12";
}

function outcomeOf(ovstost) {
  const s = Number(ovstost ?? 0);
  if (s === 1) return "home";
  if (s === 4) return "admit";
  if (s === 3) return "refer";
  if (s === 0) return "open";
  return "other";
}

/** แปลงแถวดิบจากฐาน HiWin ในหน่วยความจำให้เป็นตัวเลขช่วงเวลาต่อ visit (ไม่เก็บ HN/VN) */
export function rowToMetrics(r) {
  const vstMin = parseDateTimeMin(r.vstdttm);
  if (vstMin === null) return null;
  const vstDay = r.vstdttm instanceof Date ? r.vstdttm.toISOString().slice(0, 10) : String(r.vstdttm).trim().slice(0, 10);
  const hour = Math.floor((vstMin % 1440) / 60);
  const vstHM = vstMin % 1440;
  const clnRaw = String(r.cln || "").trim().toLowerCase();
  const clinic = KNOWN_CLINICS.has(clnRaw) ? clnRaw : "other";

  const hasLab = Number(r.has_lab) > 0;
  const hasXr = Number(r.has_xr) > 0;
  const route = hasLab && hasXr ? "lab_xr" : hasLab ? "lab_only" : hasXr ? "xr_only" : "no_dx";

  const nrx = parseHHMM(r.nrxtime);
  const drx = parseHHMM(r.drxtime);
  const drSrvMin = parseDateTimeMin(r.dr_srvdttm);
  const rxPrtMin = parseDateTimeMin(r.rx_prtdttm);

  // ช่วงเวลาซักประวัติและพบแพทย์ (ต้องมี nrxtime/drxtime หรือ fallback ไป dr_srvdttm สำหรับ reg_to_dr เมื่อไม่มี drxtime)
  const regToHx = nrx !== null ? diffParsedMinutes(vstDay, vstHM, null, nrx) : null;
  const hxToDr = (nrx !== null && drx !== null) ? diffParsedMinutes(vstDay, nrx, null, drx) : null;
  let regToDr = drx !== null ? diffParsedMinutes(vstDay, vstHM, null, drx) : null;
  if (regToDr === null && r.drxtime === undefined && drSrvMin !== null) {
    const d = drSrvMin - vstMin;
    if (d >= 0 && d <= 480) regToDr = d;
  }

  // เวลาผลตรวจออกล่าสุด (แล็บ approvetime และ/หรือ เอกซเรย์ xrytime) -> พบแพทย์ (drxtime หรือ dr_srvdttm)
  const labApproveDay = parseDay(r.lab_approvedate) !== null ? r.lab_approvedate : vstDay;
  const labApproveHM = parseHHMM(r.lab_approvetime);
  const xrDoneHM = parseHHMM(r.xr_xrytime);

  let dxAtToDr = null;
  if (hasLab || hasXr) {
    let dxMin = null;
    if (hasLab && labApproveHM !== null) {
      const ld = parseDay(labApproveDay);
      if (ld !== null) dxMin = ld * 1440 + labApproveHM;
    }
    if (hasXr && xrDoneHM !== null) {
      const vd = parseDay(vstDay);
      if (vd !== null) {
        let xm = vd * 1440 + xrDoneHM;
        if (xm < vstMin && vstHM >= 18 * 60 && xrDoneHM <= 6 * 60) xm += 1440;
        dxMin = dxMin === null ? xm : Math.max(dxMin, xm);
      }
    }
    if (dxMin !== null) {
      let drAbs = null;
      if (drx !== null) {
        const vd = parseDay(vstDay);
        if (vd !== null) {
          drAbs = vd * 1440 + drx;
          if (drAbs < vstMin && vstHM >= 18 * 60 && drx <= 6 * 60) drAbs += 1440;
        }
      } else if (drSrvMin !== null) {
        drAbs = drSrvMin;
      }
      if (drAbs !== null) {
        const d = drAbs - dxMin;
        if (d >= 0 && d <= 480) dxAtToDr = d;
      }
    }
  }

  // เวลาลงทะเบียน -> พิมพ์ใบยาเข้าห้องยา (prscpoint.prtdttm เท่านั้น ห้ามใช้ prsctime)
  let regToRx = null;
  if (rxPrtMin !== null) {
    const d = rxPrtMin - vstMin;
    if (d >= 0 && d <= 480) regToRx = d;
  }

  // เวลาภายในห้องแล็บ: ใช้ srvtime ก่อน ค่อยตกกลับ sendtime ผูกกับคอลัมน์วันที่ถ้ามี
  let labMin = null;
  let labAttempted = hasLab;
  if (hasLab) {
    const srvHM = parseHHMM(r.lab_srvtime);
    const sendHM = parseHHMM(r.lab_sendtime);
    const inHM = srvHM !== null ? srvHM : sendHM;
    const inDay = srvHM !== null ? (r.lab_srvdate || vstDay) : (r.lab_senddate || vstDay);
    if (inHM !== null && labApproveHM !== null) {
      labMin = diffParsedMinutes(inDay, inHM, r.lab_approvedate || vstDay, labApproveHM);
    }
  }

  // เวลาภายในเอกซเรย์: xryrqt.rqttime -> xryrgt.xrytime
  let xrMin = null;
  let xrAttempted = hasXr;
  if (hasXr) {
    const reqHM = parseHHMM(r.xr_rqttime);
    if (reqHM !== null && xrDoneHM !== null) {
      xrMin = diffParsedMinutes(vstDay, reqHM, null, xrDoneHM);
    }
  }

  return {
    clinic,
    unit: clnRaw,
    day: vstDay,
    hour,
    band: bandOfHour(hour),
    route,
    hasRx: rxPrtMin !== null,
    outStatus: outcomeOf(r.ovstost),
    appt: r.is_appt === undefined || r.is_appt === null ? null : Number(r.is_appt) > 0, // null = ไม่รู้ว่ามีนัดหรือไม่
    regToHx,
    hxToDr,
    regToDr,
    dxAtToDr,
    regToRx,
    labAttempted,
    labMin,
    xrAttempted,
    xrMin,
  };
}

const OUTCOMES = ["home", "admit", "refer", "open", "other"];
const UNITS = ["10100", "c0100", "20100", "other"];
const range = n => Array.from({ length: n }, (_, i) => i);
const count = (items, test) => items.reduce((n, x) => n + (test(x) ? 1 : 0), 0);
const has = k => x => Number.isFinite(x[k]) && x[k] >= 0;
const PASS_MAX = 120; // เกณฑ์นับถึงรับยา แต่ HiWin รู้แค่เวลาถึงห้องยา เกิน 120 ตรงนี้คือเกินเกณฑ์แน่นอน ส่วนเวลารับยาจริงมาจากสแกน (scan.mjs)

/** ลงทะเบียนยอดของหนึ่งคลินิก pri: ลำดับที่ยอมซ่อนเพิ่ม (น้อยซ่อนก่อน) */
function addClinic(S, id, items, known) {
  const k = x => `${id}.${x}`;
  const put = (key, test, opt) => S.cell(k(key), count(items, test), opt);
  // หน้า /details แสดงยอดนี้ไปแล้ว ต้องซ่อนตรงกันและถือว่าคนดูรู้แล้ว
  const seen = (key, test, pri, code) => put(key, test, code === undefined ? { pri } : { known: code });
  const hasDr = has("regToDr"), atRx = has("regToRx"), pass = x => atRx(x) && x.regToRx <= PASS_MAX, over = x => atRx(x) && x.regToRx > PASS_MAX;
  // 'other' ของ /details คือหน่วยนอกรายชื่อ คนละกลุ่มกับ 'other' ของ Journey (ดู addShared)
  const K = KNOWN_CLINICS.has(id) ? known?.clin[id] : undefined, KO = known?.out?.[{ 10100: "OPD", 20100: "ER" }[id]];

  seen("n", () => true, 6, K?.n);
  range(24).forEach(h => seen(`hr.${h}`, x => x.hour === h, 0, K?.hr[h]));
  S.line(k("n"), range(24).map(h => k(`hr.${h}`)));
  OUTCOMES.forEach((o, i) => seen(`out.${o}`, x => x.outStatus === o, 1, KO?.[i]));
  S.line(k("n"), OUTCOMES.map(o => k(`out.${o}`)));

  // ความครบของเวลา: ฝั่งที่ไม่มีเวลานับเป็นกลุ่มด้วย
  const split = (name, whole, yes, no, pri) => {
    put(`${name}.yes`, yes, { size: true }); put(`${name}.no`, no);
    S.line(whole, [k(`${name}.yes`), k(`${name}.no`)]);
    S.share(k(name), k(`${name}.yes`), k(`${name}.no`), pri);
  };
  split("hx", k("n"), has("regToHx"), x => !has("regToHx")(x), 3);
  split("dr", k("n"), hasDr, x => !hasDr(x), 3);

  put("pass", pass); put("over", over, { pri: 1 });
  put("rxt", atRx, { size: true }); put("norxt", x => x.hasRx && !atRx(x));
  S.line(k("rxt"), [k("pass"), k("over")]);
  S.share(k("p120"), k("pass"), k("over"), 6);
  for (const b of BANDS) {
    const inB = x => x.band === b, B = x => `${b}.${x}`;
    put(B("n"), inB, { pri: 2 });
    S.line(k(B("n")), range(24).filter(h => bandOfHour(h) === b).map(h => k(`hr.${h}`)));
    put(B("pass"), x => inB(x) && pass(x)); put(B("over"), x => inB(x) && over(x));
    put(B("rxt"), x => inB(x) && atRx(x), { free: true, size: true }); put(B("norxt"), x => inB(x) && !atRx(x), { free: true });
    S.line(k(B("n")), [k(B("rxt")), k(B("norxt"))]);
    S.line(k(B("rxt")), [k(B("pass")), k(B("over"))]);
    S.share(k(B("p120")), k(B("pass")), k(B("over")), 3);
  }
  for (const x of ["rxt", "pass", "over"]) S.line(k(x), BANDS.map(b => k(`${b}.${x}`)));
  S.line(k("n"), BANDS.map(b => k(`${b}.n`)));

  put("rx", x => x.hasRx, { pri: 3 }); put("norx", x => !x.hasRx);
  for (const r of ROUTES) {
    put(`rt.${r}`, x => x.route === r, { pri: 2 });
    put(`rx.${r}`, x => x.route === r && x.hasRx, { pri: 0 }); put(`norx.${r}`, x => x.route === r && !x.hasRx);
    S.line(k(`rt.${r}`), [k(`rx.${r}`), k(`norx.${r}`)]);
  }
  for (const x of ["rx", "norx"]) S.line(k(x), ROUTES.map(r => k(`${x}.${r}`)));
  S.line(k("n"), ROUTES.map(r => k(`rt.${r}`)));
  S.line(k("n"), [k("rx"), k("norx")]);
  S.line(k("rx"), [k("rxt"), k("norxt")]);

  put("lab", x => x.labAttempted, { pri: 3 }); put("xr", x => x.xrAttempted, { pri: 3 });
  S.line(k("lab"), [k("rt.lab_only"), k("rt.lab_xr")]);
  S.line(k("xr"), [k("rt.xr_only"), k("rt.lab_xr")]);
  const labOk = x => x.labAttempted && x.labMin !== null, xrOk = x => x.xrAttempted && x.xrMin !== null;
  split("labOk", k("lab"), labOk, x => x.labAttempted && !labOk(x), 3);
  split("xrOk", k("xr"), xrOk, x => x.xrAttempted && !xrOk(x), 3);
  put("lab04", x => labOk(x) && x.labMin < 5); put("lab5", x => labOk(x) && x.labMin >= 5, { size: true });
  S.line(k("labOk.yes"), [k("lab04"), k("lab5")]);
  S.share(k("lab04p"), k("lab04"), k("lab5"), 2);
}

// OPD แยกคนมาตามนัดกับ walk-in: "มาตามนัด" = มีนัดในวันนั้น (คลินิกใดก็ได้) นอกนั้นนับเป็น walk-in
const SPLIT = "10100", VISIT_TYPES = [["walkin", x => !x.appt], ["appt", x => x.appt]];
const canSplit = items => items.every(x => x.appt !== null);

/** ยอดแยก walk-in / มาตามนัด: สองฝั่งบวกกันได้ยอด OPD ทุกช่อง จึงต้องซ่อนพร้อมกับยอด OPD และยอดนัดที่หน้า /details แสดง
 *  pri ต่ำ: ถ้าต้องซ่อนเพิ่ม ให้ซ่อนในมุมมองแยกก่อนหน้าหลัก */
function addSplit(S, items, known) {
  const k = x => `${SPLIT}.${x}`, opd = items.filter(x => x.clinic === SPLIT), rest = items.filter(x => x.clinic !== SPLIT);
  const labOk = x => x.labAttempted && x.labMin !== null, atRx = has("regToRx");
  for (const [t, is] of VISIT_TYPES) {
    const arr = opd.filter(is), T = x => k(`${t}.${x}`), put = (key, test, opt) => S.cell(T(key), count(arr, test), opt);
    put("n", () => true, { pri: 1 });
    put("pass", x => atRx(x) && x.regToRx <= PASS_MAX); put("over", x => atRx(x) && x.regToRx > PASS_MAX);
    S.share(T("p120"), T("pass"), T("over"), 1);
    // ช่องที่หน้าเว็บแสดงค่ากลาง คนดูจึงรู้ว่าถึง 5 ครั้งหรือไม่
    for (const [key, test] of [["hx.yes", has("regToHx")], ["dr.yes", has("regToDr")], ["rxt", atRx], ["lab5", x => labOk(x) && x.labMin >= 5], ["xrOk.yes", x => x.xrAttempted && x.xrMin !== null]]) {
      put(key, test, { size: true }); put(`-${key}`, x => !test(x), { free: true });
      S.line(T("n"), [T(key), T(`-${key}`)]);
    }
    S.line(T("rxt"), [T("pass"), T("over")]);
  }
  for (const x of ["n", "pass", "over", "hx.yes", "dr.yes", "rxt", "lab5", "xrOk.yes"]) S.line(k(x), VISIT_TYPES.map(([t]) => k(`${t}.${x}`)));
  if (!known?.appt) return;
  // หน้า /details แสดงยอดนัดทั้ง รพ. รายวันและรวมทุกวัน ลบ OPD ออกจะเหลือยอดนัดของหน่วยอื่น จึงต้องปกป้องด้วย
  VISIT_TYPES.forEach(([t, is]) => S.cell(`rest.${t}`, count(rest, is)));
  S.cell("rest.n", rest.length, { free: true });
  S.line("all.n", [k("n"), "rest.n"]); S.line("rest.n", ["rest.walkin", "rest.appt"]);
  S.cell("d.appt", count(items, x => x.appt), { known: known.apptTotal });
  S.line("d.appt", [k("appt.n"), "rest.appt"]);
  known.appt.forEach((codes, i) => {
    const on = items.filter(x => known.days.indexOf(x.day) === i);
    VISIT_TYPES.forEach(([t, is]) => S.cell(`d.${t}.${i}`, count(on, is), { known: codes[t === "appt" ? 1 : 2] }));
    S.line(`d.all.day.${i}`, VISIT_TYPES.map(([t]) => `d.${t}.${i}`));
  });
  S.line("d.appt", known.appt.map((_, i) => `d.appt.${i}`));
}

/** ยอดที่ข้ามคลินิก และยอดที่หน้า /details แสดงแล้วซึ่งต่อกับ Journey ได้ */
function addShared(S, items, known) {
  S.cell("all.n", items.length, known?.clin?.all ? { known: known.clin.all.n } : { pri: 7 });
  S.line("all.n", UNITS.map(u => `${u}.n`));
  if (!known) return;
  const units = Object.keys(known.clin).filter(u => u !== "all"), rest = units.filter(u => !KNOWN_CLINICS.has(u));
  const unitOf = x => (KNOWN_CLINICS.has(x.unit) || units.includes(x.unit) ? x.unit : "other");
  const name = u => (KNOWN_CLINICS.has(u) ? u : `d.${u}`);
  const grid = (kind, size, at) => {
    range(size).forEach(i => {
      for (const u of units) if (kind !== "hr" || !KNOWN_CLINICS.has(u)) S.cell(`${name(u)}.${kind}.${i}`, count(items, x => unitOf(x) === u && at(x) === i), { known: known.clin[u][kind][i] });
      S.cell(`d.all.${kind}.${i}`, count(items, x => at(x) === i), { known: known.clin.all[kind][i] });
      S.line(`d.all.${kind}.${i}`, units.map(u => `${name(u)}.${kind}.${i}`));
      if (kind === "hr") S.line(`other.hr.${i}`, rest.map(u => `${name(u)}.hr.${i}`));
    });
    S.line("all.n", range(size).map(i => `d.all.${kind}.${i}`));
    for (const u of units) if (kind !== "hr" || !KNOWN_CLINICS.has(u)) S.line(`${name(u)}.n`, range(size).map(i => `${name(u)}.${kind}.${i}`));
  };
  for (const u of rest) S.cell(`${name(u)}.n`, count(items, x => unitOf(x) === u), { known: known.clin[u].n });
  S.line("other.n", rest.map(u => `${name(u)}.n`));
  grid("hr", 24, x => x.hour);
  grid("day", known.days.length, x => known.days.indexOf(x.day));
  if (known.out) OUTCOMES.forEach((o, i) => {
    S.cell(`d.out.${o}`, count(items, x => x.outStatus === o && (x.clinic === "c0100" || x.clinic === "other")), { known: known.out.OTHER[i] });
    S.line(`d.out.${o}`, [`c0100.out.${o}`, `other.out.${o}`]);
  });
  for (const [key, code] of [["lab", known.lab], ["xr", known.xr], ["rx", known.rx]]) if (code !== null) {
    S.cell(`d.${key}`, UNITS.reduce((n, u) => n + S.cells.get(`${u}.${key}`).v, 0), { known: code });
    S.line(`d.${key}`, UNITS.map(u => `${u}.${key}`));
  }
}

/** ยอดที่หน้า /details ส่งออกแล้ว (ซ่อนกลุ่มเล็กแล้ว) ในรูปที่ Journey ใช้เทียบ */
const knownOf = report => report && {
  days: report.days,
  clin: Object.fromEntries(report.clin.map(c => [c.id, c])),
  out: report.out, lab: report.lab ? report.lab.v : null, xr: report.xr ? report.xr.v : null, rx: report.rx ? report.rx.t : null,
  appt: report.appt, apptTotal: report.total?.appt,
};

/** ค่าเวลา: ไม่บอกจำนวน เพราะเอาไปลบกับยอดอื่นหากลุ่มเล็กได้ ค่าว่าง = มีเวลาไม่ถึง 5 ครั้ง (รวมไม่มีเลย) */
const timing = (items, key) => {
  const { n, ...st } = statsOf(items.map(x => x[key]));
  return st;
};

/** มุมมองแยก: จำนวนครั้ง สัดส่วนใน 120 นาที และค่าเวลาแต่ละช่วงเท่านั้น ยิ่งแยกหลายยอดยิ่งต้องซ่อนมาก */
const summarizeSplit = (S, items) => Object.fromEntries(VISIT_TYPES.map(([t, is]) => {
  const arr = items.filter(is), route = r => arr.filter(x => x.route === r);
  return [t, {
    n: S.out(`${SPLIT}.${t}.n`), rx120: S.out(`${SPLIT}.${t}.p120`),
    regToHx: timing(arr, "regToHx"), hxToDr: timing(arr, "hxToDr"), regToDr: timing(arr, "regToDr"), regToRx: timing(arr, "regToRx"),
    lab: timing(arr.filter(x => x.labMin >= 5), "labMin"), labToDr: timing(route("lab_only"), "dxAtToDr"),
    xr: timing(arr.filter(x => x.xrAttempted), "xrMin"), xrToDr: timing(route("xr_only"), "dxAtToDr"),
  }];
}));

function summarizeClinic(S, id, label, items) {
  const get = x => S.out(`${id}.${x}`);
  const routes = ROUTES.map(rid => {
    const arr = items.filter(x => x.route === rid);
    return {
      id: rid,
      n: get(`rt.${rid}`),
      rxN: get(`rx.${rid}`),
      regToHx: timing(arr, "regToHx"),
      hxToDr: timing(arr, "hxToDr"),
      regToDr: timing(arr, "regToDr"),
      dxAtToDr: timing(arr, "dxAtToDr"),
      regToRx: timing(arr, "regToRx"),
    };
  });
  const heatmap = range(24).map(h => {
    const arr = items.filter(x => x.hour === h);
    return { h, n: get(`hr.${h}`), regToRx: timing(arr, "regToRx") };
  });
  const bands = BANDS.map(bid => {
    const arr = items.filter(x => x.band === bid);
    return {
      id: bid,
      n: get(`${bid}.n`),
      rx120: get(`${bid}.p120`),
      regToRx: timing(arr, "regToRx"),
    };
  });

  // สรุปคอขวดสำคัญ (เฉพาะเมื่อ n >= 5 และไม่รวม ER คีย์ย้อนหลังในส่วน hxToDr)
  const erRetrospective = id === "20100";
  const noDx = routes.find(r => r.id === "no_dx");
  const labOnly = routes.find(r => r.id === "lab_only");
  const delta = key => (!erRetrospective && noDx[key].med !== null && labOnly[key].med !== null ? labOnly[key].med - noDx[key].med : null);
  // ชั่วโมงหนาแน่นสุดดูจากยอดที่แสดงเท่านั้น ถ้ามีชั่วโมงที่ซ่อนไว้และมากกว่า จะไม่บอกว่าชั่วโมงใด
  const peak = heatmap.reduce((a, x) => (x.n >= 5 && x.n > (a?.n ?? 0) ? x : a), null);
  const busiest = Math.max(...range(24).map(h => S.cells.get(`${id}.hr.${h}`).v));

  return {
    id,
    label,
    n: get("n"),
    erRetrospective,
    overall: {
      regToHx: timing(items, "regToHx"),
      hxToDr: timing(items, "hxToDr"),
      regToDr: timing(items, "regToDr"),
      hxCov: get("hx"),
      drCov: get("dr"),
      rx120: { ...get("p120"), over: get("over") },
      dxAtToDr: timing(items, "dxAtToDr"),
      regToRx: timing(items, "regToRx"),
    },
    bottlenecks: {
      labDeltaHx: delta("hxToDr"),
      labDeltaReg: delta("regToDr"),
      postLabMed: labOnly.dxAtToDr.med,
      postLabP80: labOnly.dxAtToDr.p80,
      peakHour: peak && peak.n === busiest ? peak.h : null,
      peakN: peak && peak.n === busiest ? peak.n : null,
    },
    flow: {
      total: get("n"),
      routes: Object.fromEntries(ROUTES.map(r => [r, get(`rt.${r}`)])),
      rxByRoute: Object.fromEntries(ROUTES.map(r => [r, get(`rx.${r}`)])),
      rxTotal: get("rx"),
      outcomes: Object.fromEntries(OUTCOMES.map(o => [o, get(`out.${o}`)])),
    },
    routes,
    lab: { total: get("lab"), cov: get("labOk"), zeroToFour: get("lab04p"), geFive: timing(items.filter(x => x.labMin >= 5), "labMin") },
    xr: { total: get("xr"), cov: get("xrOk"), stats: timing(items.filter(x => x.xrAttempted), "xrMin") },
    heatmap,
    bands,
    split: S.cells.has(`${id}.appt.n`) ? summarizeSplit(S, items) : null, // null = หน่วยนี้ไม่แยก หรืออ่านข้อมูลนัดไม่ได้
  };
}

/** ยอดทั้งหมดของรอบนี้ที่ซ่อนพร้อมกันแล้ว report คือผลหน้า /details ช่วงเดียวกัน */
export function secureJourney(items, report) {
  const S = new Suppressor(), known = knownOf(report);
  UNITS.forEach(u => addClinic(S, u, items.filter(x => x.clinic === u), known));
  addShared(S, items, known);
  if (canSplit(items)) addSplit(S, items, known);
  return S.secure();
}

/** รวมผลทั้งหมดเป็นโครงสร้าง NYFlow Journey (Zero-PII + ซ่อนกลุ่มเล็กทั้งชุด) */
export async function aggregateJourney(rawRows, { from, until, capabilities, report }) {
  const items = rawRows.map(rowToMetrics).filter(Boolean);
  const S = await secureJourney(items, report);
  return {
    from,
    until,
    capabilities: {
      hasTimeCols: Boolean(capabilities?.hasTimeCols),
      hasLabDates: Boolean(capabilities?.hasLabDates),
      hasXrReq: Boolean(capabilities?.hasXrReq),
    },
    // ทุกหน่วยส่งเฉพาะยอดรวม ถ้าส่งรายละเอียดด้วยจะเอายอดคลินิกอื่นมาลบหากันได้
    clinics: JOURNEY_CLINICS.map(([id, label]) => (id === "all" ? { id, label, n: S.out("all.n") } : summarizeClinic(S, id, label, items.filter(x => x.clinic === id)))),
  };
}

// มีนัดในวันที่มา: นิยามเดียวกับยอดนัดในหน้า /details (report.mjs)
const APPT = `
  EXISTS(SELECT 1 FROM oapp a WHERE a.hn=o.hn AND a.fudate=DATE(o.vstdttm) AND a.vstdate<a.fudate) AS is_appt,`;

// คิวรีแบบเต็ม (เมื่อบัญชี nyflow มีสิทธิ์คอลัมน์ Journey ครบ)
const SQL_FULL = appt => `SELECT${appt}
  DATE_FORMAT(o.vstdttm,'%Y-%m-%d %H:%i') AS vstdttm,
  ${CLN_EXPR} AS cln,
  COALESCE(o.ovstost,0) AS ovstost,
  o.nrxtime,
  o.drxtime,
  (SELECT DATE_FORMAT(MIN(d.srvdttm),'%Y-%m-%d %H:%i') FROM ovstdr d WHERE d.vn=o.vn AND d.srvdttm>='1000-01-01') AS dr_srvdttm,
  (SELECT COUNT(*) FROM lbbk l WHERE l.vn=o.vn) AS has_lab,
  (SELECT MIN(DATE_FORMAT(l.senddate,'%Y-%m-%d')) FROM lbbk l WHERE l.vn=o.vn AND l.senddate>='1000-01-01') AS lab_senddate,
  (SELECT MIN(NULLIF(l.sendtime,0)) FROM lbbk l WHERE l.vn=o.vn) AS lab_sendtime,
  (SELECT MIN(DATE_FORMAT(l.srvdate,'%Y-%m-%d')) FROM lbbk l WHERE l.vn=o.vn AND l.srvdate>='1000-01-01') AS lab_srvdate,
  (SELECT MIN(NULLIF(l.srvtime,0)) FROM lbbk l WHERE l.vn=o.vn) AS lab_srvtime,
  (SELECT MAX(DATE_FORMAT(l.approvedate,'%Y-%m-%d')) FROM lbbk l WHERE l.vn=o.vn AND l.approvedate>='1000-01-01') AS lab_approvedate,
  (SELECT MAX(NULLIF(TRIM(l.approvetime),'')) FROM lbbk l WHERE l.vn=o.vn) AS lab_approvetime,
  (SELECT COUNT(*) FROM xryrqt x WHERE x.vn=o.vn) AS has_xr,
  (SELECT MIN(NULLIF(x.rqttime,0)) FROM xryrqt x WHERE x.vn=o.vn) AS xr_rqttime,
  (SELECT MAX(NULLIF(g.xrytime,0)) FROM xryrgt g WHERE g.vn=o.vn) AS xr_xrytime,
  (SELECT DATE_FORMAT(MAX(f.prtdttm),'%Y-%m-%d %H:%i') FROM prsc p JOIN prscpoint f ON f.prscno=p.prscno WHERE p.vn=o.vn AND f.prtdttm>='1000-01-01') AS rx_prtdttm
FROM ovst o
WHERE ${IN_RANGE} AND o.vn IS NOT NULL AND TRIM(o.vn) NOT IN ('','0')`;

// คิวรีแบบพื้นฐาน (ใช้ได้ทันทีกับสิทธิ์ v1.1.0 เดิม ไม่ต้องรอเพิ่มสิทธิ์ 4 บรรทัด)
const SQL_BASE = appt => `SELECT${appt}
  DATE_FORMAT(o.vstdttm,'%Y-%m-%d %H:%i') AS vstdttm,
  ${CLN_EXPR} AS cln,
  COALESCE(o.ovstost,0) AS ovstost,
  (SELECT DATE_FORMAT(MIN(d.srvdttm),'%Y-%m-%d %H:%i') FROM ovstdr d WHERE d.vn=o.vn AND d.srvdttm>='1000-01-01') AS dr_srvdttm,
  (SELECT COUNT(*) FROM lbbk l WHERE l.vn=o.vn) AS has_lab,
  (SELECT MAX(NULLIF(TRIM(l.approvetime),'')) FROM lbbk l WHERE l.vn=o.vn) AS lab_approvetime,
  (SELECT COUNT(*) FROM xryrqt x WHERE x.vn=o.vn) AS has_xr,
  (SELECT MAX(NULLIF(g.xrytime,0)) FROM xryrgt g WHERE g.vn=o.vn) AS xr_xrytime,
  (SELECT DATE_FORMAT(MAX(f.prtdttm),'%Y-%m-%d %H:%i') FROM prsc p JOIN prscpoint f ON f.prscno=p.prscno WHERE p.vn=o.vn AND f.prtdttm>='1000-01-01') AS rx_prtdttm
FROM ovst o
WHERE ${IN_RANGE} AND o.vn IS NOT NULL AND TRIM(o.vn) NOT IN ('','0')`;

const isPermOrFieldErr = e => /ER_(COLUMNACCESS_DENIED|TABLEACCESS_DENIED|BAD_FIELD)|ACCESS_DENIED/.test(e?.code || "");

/** ดึงข้อมูลและคำนวณยอดรวม NYFlow Journey โดยลองโหมดเต็มก่อน แล้วลดระดับอัตโนมัติหากยังไม่ได้เพิ่มสิทธิ์ 4 บรรทัด */
export async function buildJourney(q, from, to, onSkip = () => {}, report = null) {
  const until = new Date(Date.parse(to + "T00:00:00Z") - 864e5).toISOString().slice(0, 10);
  const appt = report?.appt === null ? "" : APPT; // หน้า /details อ่านตารางนัดไม่ได้ในรอบนี้ Journey จึงไม่แยก แต่ส่วนอื่นยังทำงาน
  try {
    const rows = await q(SQL_FULL(appt), [from, to]);
    return aggregateJourney(rows, { from, until, report, capabilities: { hasTimeCols: true, hasLabDates: true, hasXrReq: true } });
  } catch (e) {
    if (e.fatal || !isPermOrFieldErr(e)) throw e;
    onSkip("journey_full", e);
    const rows = await q(SQL_BASE(appt), [from, to]);
    return aggregateJourney(rows, { from, until, report, capabilities: { hasTimeCols: false, hasLabDates: false, hasXrReq: false } });
  }
}
