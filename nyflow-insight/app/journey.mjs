// NYFlow Journey: คำนวณยอดรวมเส้นทางผู้ป่วย (Zero-PII)
// กติกาหลัก (architecture-v2.md):
// 1. ตัวชี้วัดเวลารอชุดเดียว: Median (P50), IQR (P25-P75), P80 (ไม่ใช้ P90/P95)
// 2. ซ่อนกลุ่มเล็ก n < 5 ทุกมุมมอง (n = -1 และค่าเปอร์เซ็นไทล์ทั้งหมดเป็น null)
// 3. ห้ามเก็บหรือส่งออก HN, VN หรือข้อความดิบจากฐานข้อมูล (ผ่าน assertAggregate เสมอ)
// 4. ติดป้ายความน่าเชื่อถือของเวลา: แยกแล็บ 0-4 น. กับ >=5 น., เตือน ER คีย์ย้อนหลัง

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

const mask = n => (n > 0 && n < 5 ? -1 : n);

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

/**
 * สัดส่วนผ่านเป้า สธ. ≤120 นาที เป็นจำนวนเต็มเสมอ (assertAggregate ไม่รับทศนิยม)
 * bound: 0 = ค่าจริงปัดเศษ, 1 = "อย่างน้อย pct", -1 = "ไม่เกิน pct"
 * เมื่อฝั่งเกินหรือฝั่งผ่านมี 1-4 ราย pct คิดจาก n อย่างเดียว จึงคำนวณย้อนหาจำนวนจริงไม่ได้
 * over: -1 = มี 1-4 ราย, -2 = ซ่อนเพิ่ม เพราะ n - over จะบอกจำนวนฝั่งผ่านที่มี 1-4 ราย
 */
export function pass120Of(values) {
  const clean = values.filter(v => Number.isFinite(v) && v >= 0 && v < 1e5);
  const n = clean.length;
  if (n === 0) return { pct: null, bound: 0, over: 0 };
  if (n < 5) return { pct: null, bound: 0, over: -1 };
  const over = clean.filter(v => v > 120).length, pass = n - over;
  if (over === 0) return { pct: 100, bound: 0, over };
  if (pass === 0) return { pct: 0, bound: 0, over };
  if (n < 9) return { pct: null, bound: 0, over: -2 }; // กลุ่ม 5-8 ราย ขอบเขตแคบจนเดาจำนวนได้
  if (over < 5) return { pct: Math.floor((100 * (n - 4)) / n), bound: 1, over: -1 };
  if (pass < 5) return { pct: Math.ceil(400 / n), bound: -1, over: -2 };
  // ปัดเศษแล้วต้องไม่กลายเป็น 0% หรือ 100% ทั้งที่มีทั้งสองฝั่ง
  return { pct: Math.min(99, Math.max(1, Math.round((100 * pass) / n))), bound: 0, over };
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
    hour,
    band: bandOfHour(hour),
    route,
    hasRx: rxPrtMin !== null,
    outStatus: outcomeOf(r.ovstost),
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

function summarizeClinic(id, label, items) {
  const byRoute = Object.fromEntries(ROUTES.map(r => [r, []]));
  const byHour = Array.from({ length: 24 }, () => []);
  const byBand = Object.fromEntries(BANDS.map(b => [b, []]));
  const outCounts = { home: 0, admit: 0, refer: 0, open: 0, other: 0 };
  const routeRx = Object.fromEntries(ROUTES.map(r => [r, 0]));
  const labValid = [], labGeFive = [], xrValid = [];
  let labTotal = 0, labZeroToFour = 0, xrTotal = 0;

  for (const x of items) {
    byRoute[x.route].push(x);
    byHour[x.hour].push(x);
    byBand[x.band].push(x);
    outCounts[x.outStatus] = (outCounts[x.outStatus] || 0) + 1;
    if (x.hasRx) routeRx[x.route] += 1;
    if (x.labAttempted) {
      labTotal += 1;
      if (x.labMin !== null) {
        labValid.push(x.labMin);
        if (x.labMin < 5) labZeroToFour += 1;
        else labGeFive.push(x.labMin);
      }
    }
    if (x.xrAttempted) {
      xrTotal += 1;
      if (x.xrMin !== null) xrValid.push(x.xrMin);
    }
  }

  const routes = ROUTES.map(rid => {
    const arr = byRoute[rid];
    return {
      id: rid,
      n: mask(arr.length),
      rxN: mask(routeRx[rid]),
      regToHx: statsOf(arr.map(x => x.regToHx)),
      hxToDr: statsOf(arr.map(x => x.hxToDr)),
      regToDr: statsOf(arr.map(x => x.regToDr)),
      pass120: pass120Of(arr.map(x => x.regToDr)),
      dxAtToDr: statsOf(arr.map(x => x.dxAtToDr)),
      regToRx: statsOf(arr.map(x => x.regToRx)),
    };
  });

  const labExcluded = labTotal - labValid.length;
  const xrExcluded = xrTotal - xrValid.length;
  const lab = {
    total: mask(labTotal),
    valid: mask(labValid.length),
    excluded: mask(labExcluded),
    zeroToFour: mask(labZeroToFour),
    pctZeroToFour: labValid.length >= 5 ? Math.round((100 * labZeroToFour) / labValid.length) : null,
    allValid: statsOf(labValid),
    geFive: statsOf(labGeFive),
  };
  const xr = {
    total: mask(xrTotal),
    valid: mask(xrValid.length),
    excluded: mask(xrExcluded),
    stats: statsOf(xrValid),
  };

  const heatmap = byHour.map((arr, h) => ({
    h,
    n: mask(arr.length),
    regToDr: statsOf(arr.map(x => x.regToDr)),
    hxToDr: statsOf(arr.map(x => x.hxToDr)),
  }));

  const bands = BANDS.map(bid => {
    const arr = byBand[bid];
    return {
      id: bid,
      n: mask(arr.length),
      regToDr: statsOf(arr.map(x => x.regToDr)),
      pass120: pass120Of(arr.map(x => x.regToDr)),
      hxToDr: statsOf(arr.map(x => x.hxToDr)),
      dxAtToDr: statsOf(arr.map(x => x.dxAtToDr)),
      regToRx: statsOf(arr.map(x => x.regToRx)),
    };
  });

  const flow = {
    total: mask(items.length),
    routes: Object.fromEntries(ROUTES.map(r => [r, mask(byRoute[r].length)])),
    rxByRoute: Object.fromEntries(ROUTES.map(r => [r, mask(routeRx[r])])),
    rxTotal: mask(items.filter(x => x.hasRx).length),
    outcomes: Object.fromEntries(Object.entries(outCounts).map(([k, v]) => [k, mask(v)])),
  };

  // สรุปคอขวดสำคัญ (เฉพาะเมื่อ n >= 5 และไม่รวม ER คีย์ย้อนหลังในส่วน hxToDr)
  const erRetrospective = id === "20100";
  const noDx = routes.find(r => r.id === "no_dx");
  const labOnly = routes.find(r => r.id === "lab_only");
  const labDeltaHx = !erRetrospective && noDx.hxToDr.med !== null && labOnly.hxToDr.med !== null
    ? labOnly.hxToDr.med - noDx.hxToDr.med : null;
  const labDeltaReg = !erRetrospective && noDx.regToDr.med !== null && labOnly.regToDr.med !== null
    ? labOnly.regToDr.med - noDx.regToDr.med : null;
  let peakHour = null, peakN = 0;
  for (const h of byHour.keys()) {
    if (byHour[h].length >= 5 && byHour[h].length > peakN) { peakN = byHour[h].length; peakHour = h; }
  }

  return {
    id,
    label,
    n: mask(items.length),
    erRetrospective,
    overall: {
      regToHx: statsOf(items.map(x => x.regToHx)),
      hxToDr: statsOf(items.map(x => x.hxToDr)),
      regToDr: statsOf(items.map(x => x.regToDr)),
      pass120: pass120Of(items.map(x => x.regToDr)),
      dxAtToDr: statsOf(items.map(x => x.dxAtToDr)),
      regToRx: statsOf(items.map(x => x.regToRx)),
    },
    bottlenecks: {
      labDeltaHx,
      labDeltaReg,
      postLabMed: labOnly.dxAtToDr.med,
      postLabP80: labOnly.dxAtToDr.p80,
      peakHour,
      peakN: mask(peakN),
    },
    flow,
    routes,
    lab,
    xr,
    heatmap,
    bands,
  };
}

/** รวมผลทั้งหมดเป็นโครงสร้าง NYFlow Journey (Zero-PII + Small-cell Suppression n < 5) */
export function aggregateJourney(rawRows, { from, until, capabilities }) {
  const items = rawRows.map(rowToMetrics).filter(Boolean);
  const byClinic = { all: items, "10100": [], c0100: [], "20100": [], other: [] };
  for (const x of items) byClinic[x.clinic].push(x);
  return {
    from,
    until,
    capabilities: {
      hasTimeCols: Boolean(capabilities?.hasTimeCols),
      hasLabDates: Boolean(capabilities?.hasLabDates),
      hasXrReq: Boolean(capabilities?.hasXrReq),
    },
    clinics: JOURNEY_CLINICS.map(([id, label]) => summarizeClinic(id, label, byClinic[id])),
  };
}

// คิวรีแบบเต็ม (เมื่อบัญชี nyflow มีสิทธิ์คอลัมน์ Journey ครบ)
const SQL_FULL = `SELECT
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
const SQL_BASE = `SELECT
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
export async function buildJourney(q, from, to, onSkip = () => {}) {
  const until = new Date(Date.parse(to + "T00:00:00Z") - 864e5).toISOString().slice(0, 10);
  try {
    const rows = await q(SQL_FULL, [from, to]);
    return aggregateJourney(rows, { from, until, capabilities: { hasTimeCols: true, hasLabDates: true, hasXrReq: true } });
  } catch (e) {
    if (e.fatal || !isPermOrFieldErr(e)) throw e;
    onSkip("journey_full", e);
    const rows = await q(SQL_BASE, [from, to]);
    return aggregateJourney(rows, { from, until, capabilities: { hasTimeCols: false, hasLabDates: false, hasXrReq: false } });
  }
}
