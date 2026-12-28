// เวลาคัดกรองและเวลาอยู่ใน ER จาก NYFlow Link (แตะบัตร / คัดกรองจริง)
// แยกคนละฐานกับ HiWin ห้ามบวกกัน อยู่ในแรมเท่านั้น และอ่านไม่ได้ต้องไม่กระทบส่วนอื่นของ Dashboard
import { Suppressor } from "./suppress.mjs";
import { round5, roughPeriod } from "./publish.mjs";

export const ER_LINK_URL = "http://link-app:8791/er-metrics";
export const ESIS = ["ESI-1", "ESI-2", "ESI-3", "ESI-4", "ESI-5", "unassigned"];
export const DISPOSITIONS = ["discharge", "admit", "refer", "opd", "lwbs", "dead", "other", "open"];
export const ORIGINS = ["walk_in", "opd", "other_unit", "other_hospital", "unspecified"];
export const DELAY_REASONS = [
  "wait_doctor", "wait_lab_xray", "wait_observe", "wait_bed",
  "wait_refer_accept", "wait_refer", "wait_pharmacy", "wait_relative", "forgot_depart", "other",
];
export const ER_LINK_WORDS = new Set([...ESIS, ...DISPOSITIONS, ...ORIGINS, ...DELAY_REASONS]);

const isCount = x => Number.isSafeInteger(x) && x >= 0 && x < 1e5;
const isMin = x => x === null || (Number.isSafeInteger(x) && x >= 0 && x <= 1440);

function parseTiming(t) {
  if (!t || typeof t !== "object" || !isCount(t.n)) return null;
  if (!isMin(t.med) || !isMin(t.p25) || !isMin(t.p75) || !isMin(t.p80)) return null;
  if (t.n === 0 && (t.med !== null || t.p25 !== null || t.p75 !== null || t.p80 !== null)) return null;
  return { n: t.n, med: t.med, p25: t.p25, p75: t.p75, p80: t.p80 };
}

/** ตรวจรูปแบบคำตอบจาก Link /er-metrics: คืนอ็อบเจกต์มาตรฐานหรือ null ถ้าผิดรูปหรือผิดช่วงวัน */
export function parseErLink(body, from, until) {
  if (!body || typeof body !== "object") return null;
  if (body.from !== from || body.until !== until) return null;
  if (!isCount(body.purged_days ?? 0)) return null;
  const c = body.counts, tr = body.triage, lo = body.los;
  if (!c || !tr || !lo || !body.by_esi || !body.by_disposition || !body.by_origin || !body.delay_reasons) return null;
  if (![c.total, c.closed, c.open, c.bound, c.pending_bind].every(isCount)) return null;
  if (c.closed + c.open !== c.total || c.bound + c.pending_bind !== c.total) return null;
  const triageBase = parseTiming(tr);
  const losBase = parseTiming(lo);
  if (!triageBase || !losBase) return null;
  if (![tr.le5, tr.le10, tr.retro].every(isCount) || tr.le5 > tr.le10 || tr.le10 > tr.n || tr.retro > tr.n || tr.n > c.total) return null;
  if (![lo.le240, lo.over2h, lo.over4h, lo.open_over2h].every(isCount)) return null;
  if (lo.le240 + lo.over4h !== lo.n || lo.over4h > lo.over2h || lo.over2h > lo.n || lo.n > c.closed || lo.open_over2h > c.open) return null;

  const byEsi = {};
  let esiSum = 0, esiLosSum = 0;
  for (const k of ESIS) {
    const row = body.by_esi[k];
    if (!row || !isCount(row.n)) return null;
    const rowLos = parseTiming(row.los);
    if (!rowLos || rowLos.n > row.n) return null;
    byEsi[k] = { n: row.n, los: rowLos };
    esiSum += row.n;
    esiLosSum += rowLos.n;
  }
  if (esiSum !== c.total || esiLosSum !== lo.n) return null;

  const byDisposition = {};
  let dispSum = 0;
  for (const k of DISPOSITIONS) {
    if (!isCount(body.by_disposition[k])) return null;
    byDisposition[k] = body.by_disposition[k];
    dispSum += body.by_disposition[k];
  }
  if (dispSum !== c.total || byDisposition.open !== c.open) return null;

  const byOrigin = {};
  let orgSum = 0;
  for (const k of ORIGINS) {
    if (!isCount(body.by_origin[k])) return null;
    byOrigin[k] = body.by_origin[k];
    orgSum += body.by_origin[k];
  }
  if (orgSum !== c.total) return null;

  const delayReasons = {};
  let delaySum = 0;
  for (const k of DELAY_REASONS) {
    if (!isCount(body.delay_reasons[k])) return null;
    delayReasons[k] = body.delay_reasons[k];
    delaySum += body.delay_reasons[k];
  }
  if (delaySum > lo.over2h) return null;

  return {
    from,
    until,
    purgedDays: body.purged_days ?? 0,
    counts: { total: c.total, closed: c.closed, open: c.open, bound: c.bound, pendingBind: c.pending_bind },
    triage: { ...triageBase, le5: tr.le5, le10: tr.le10, retro: tr.retro },
    los: { ...losBase, le240: lo.le240, over2h: lo.over2h, over4h: lo.over4h, openOver2h: lo.open_over2h },
    byEsi,
    byDisposition,
    byOrigin,
    delayReasons,
  };
}

const statsOut = (t, allowSmall) => (
  allowSmall || t.n >= 5
    ? { med: t.med, p25: t.p25, p75: t.p75, p80: t.p80 }
    : { med: null, p25: null, p75: null, p80: null }
);

/** ซ่อนกลุ่ม 1-4 แบบทั้งชุดด้วย Suppressor เพื่อไม่ให้ลบย้อนหาตัวคนได้ และปัดทีละ 5 เมื่อ round=true */
export async function maskErLink(raw, { round = false } = {}) {
  const S = new Suppressor();
  const put = (k, v, opt = {}) => S.cell(k, v, { pri: 2, ...opt });
  const hid = (k, v) => S.cell(k, v);

  put("total", raw.counts.total, { pri: 6 });
  put("closed", raw.counts.closed, { pri: 4 });
  put("open", raw.counts.open, { pri: 4 });
  S.line("total", ["closed", "open"]);

  put("bound", raw.counts.bound, { pri: 3 });
  put("pendingBind", raw.counts.pendingBind, { pri: 3 });
  S.line("total", ["bound", "pendingBind"]);

  // แยกตามระดับ ESI และเวลา LOS ต่อ ESI (size: true เพราะการแสดงเปอร์เซ็นไทล์บอกว่า n >= 5)
  const esiKeys = [], esiLosKeys = [];
  for (const k of ESIS) {
    const row = raw.byEsi[k];
    const nk = `esi.${k}`, lk = `esiLos.${k}`, rk = `esiNoLos.${k}`;
    put(nk, row.n, { pri: 3 });
    put(lk, row.los.n, { pri: 2, size: true });
    hid(rk, row.n - row.los.n);
    S.line(nk, [lk, rk]);
    esiKeys.push(nk);
    esiLosKeys.push(lk);
  }
  S.line("total", esiKeys);

  // ผลจำหน่าย (ใช้ช่อง "open" เดียวกันเพื่อไม่ให้ขัดกับ closed + open = total)
  const dispKeys = [];
  for (const k of DISPOSITIONS) {
    if (k === "open") { dispKeys.push("open"); continue; }
    const dk = `disp.${k}`;
    put(dk, raw.byDisposition[k], { pri: 2 });
    dispKeys.push(dk);
  }
  S.line("total", dispKeys);

  // ที่มา
  const orgKeys = [];
  for (const k of ORIGINS) {
    const ok = `org.${k}`;
    put(ok, raw.byOrigin[k], { pri: 1 });
    orgKeys.push(ok);
  }
  S.line("total", orgKeys);

  // เวลาคัดกรอง
  put("triage.n", raw.triage.n, { pri: 4, size: true });
  hid("triage.none", raw.counts.total - raw.triage.n);
  S.line("total", ["triage.n", "triage.none"]);
  put("triage.le5", raw.triage.le5, { pri: 2 });
  put("triage.le10", raw.triage.le10, { pri: 2 });
  hid("triage.gt5le10", raw.triage.le10 - raw.triage.le5);
  hid("triage.gt10", raw.triage.n - raw.triage.le10);
  S.line("triage.le10", ["triage.le5", "triage.gt5le10"]);
  S.line("triage.n", ["triage.le10", "triage.gt10"]);
  put("triage.retro", raw.triage.retro, { pri: 1 });
  hid("triage.obs", raw.triage.n - raw.triage.retro);
  S.line("triage.n", ["triage.retro", "triage.obs"]);

  // เวลาอยู่ใน ER (LOS)
  put("los.n", raw.los.n, { pri: 4, size: true });
  hid("los.none", raw.counts.closed - raw.los.n);
  S.line("closed", ["los.n", "los.none"]);
  S.line("los.n", esiLosKeys);
  put("los.le240", raw.los.le240, { pri: 3 });
  put("los.over4h", raw.los.over4h, { pri: 2 });
  S.line("los.n", ["los.le240", "los.over4h"]);
  S.share("los.in4h", "los.le240", "los.over4h", 4); // คิดจากยอดจริง แล้วซ่อนหรือบอกเป็นขอบเขตเหมือนสัดส่วนอื่น
  S.merge = round;
  put("los.over2h", raw.los.over2h, { pri: 3 });
  hid("los.lt2h", raw.los.n - raw.los.over2h);
  hid("los.h2to4", raw.los.over2h - raw.los.over4h);
  S.line("los.n", ["los.lt2h", "los.over2h"]);
  S.line("los.over2h", ["los.h2to4", "los.over4h"]);
  put("los.openOver2h", raw.los.openOver2h, { pri: 2 });
  hid("los.openLt2h", raw.counts.open - raw.los.openOver2h);
  S.line("open", ["los.openOver2h", "los.openLt2h"]);

  // สาเหตุที่อยู่เกิน 2 ชม.
  const delayKeys = [];
  let delaySum = 0;
  for (const k of DELAY_REASONS) {
    const dk = `delay.${k}`;
    put(dk, raw.delayReasons[k], { pri: 1 });
    delayKeys.push(dk);
    delaySum += raw.delayReasons[k];
  }
  hid("delay.none", raw.los.over2h - delaySum);
  S.line("los.over2h", [...delayKeys, "delay.none"]);

  await S.secure();
  const out = k => S.out(k);

  const built = {
    from: raw.from,
    until: raw.until,
    purgedDays: raw.purgedDays,
    rounded: false,
    counts: {
      total: out("total"),
      closed: out("closed"),
      open: out("open"),
      bound: out("bound"),
      pendingBind: out("pendingBind"),
    },
    triage: {
      n: out("triage.n"),
      ...statsOut(raw.triage, false),
      le5: out("triage.le5"),
      le10: out("triage.le10"),
      retro: out("triage.retro"),
    },
    los: {
      n: out("los.n"),
      ...statsOut(raw.los, false),
      le240: out("los.le240"),
      over2h: out("los.over2h"),
      over4h: out("los.over4h"),
      in4h: out("los.in4h"),
      openOver2h: out("los.openOver2h"),
    },
    byEsi: ESIS.map(k => ({
      id: k,
      n: out(`esi.${k}`),
      los: { n: out(`esiLos.${k}`), ...statsOut(raw.byEsi[k].los, false) },
    })),
    byDisposition: Object.fromEntries(DISPOSITIONS.map(k => [k, k === "open" ? out("open") : out(`disp.${k}`)])),
    byOrigin: Object.fromEntries(ORIGINS.map(k => [k, out(`org.${k}`)])),
    delayReasons: DELAY_REASONS.map(k => ({ id: k, n: out(`delay.${k}`) })),
  };

  if (!round) return built;
  const rounded = round5(built);
  return { ...rounded, purgedDays: raw.purgedDays, rounded: true };
}

/** สัดส่วนจากยอดจริง ปัดแล้วต้องไม่กลายเป็น 0% หรือ 100% ทั้งที่มีทั้งสองฝั่ง */
const shareFull = (yes, no) => {
  const n = yes + no, pct = Math.round(100 * yes / n);
  return { pct: !n ? null : yes && no ? Math.min(99, Math.max(1, pct)) : pct, bound: 0, hid: false };
};

/** เลขเต็มจาก Link สำหรับโหมดเลขเต็มในหน่วยความจำเท่านั้น (ห้ามเขียนลง latest.json หรือส่งออกไฟล์) */
export function fullErLink(raw) {
  return {
    from: raw.from,
    until: raw.until,
    purgedDays: raw.purgedDays,
    rounded: false,
    counts: { ...raw.counts },
    triage: { ...raw.triage, ...statsOut(raw.triage, true), few: raw.triage.n > 0 && raw.triage.n < 10 },
    los: { ...raw.los, ...statsOut(raw.los, true), in4h: shareFull(raw.los.le240, raw.los.over4h), few: raw.los.n > 0 && raw.los.n < 10 },
    byEsi: ESIS.map(k => ({
      id: k,
      n: raw.byEsi[k].n,
      few: raw.byEsi[k].n > 0 && raw.byEsi[k].n < 10,
      los: {
        n: raw.byEsi[k].los.n,
        ...statsOut(raw.byEsi[k].los, true),
        few: raw.byEsi[k].los.n > 0 && raw.byEsi[k].los.n < 10,
      },
    })),
    byDisposition: { ...raw.byDisposition },
    byOrigin: { ...raw.byOrigin },
    delayReasons: DELAY_REASONS.map(k => ({ id: k, n: raw.delayReasons[k] })),
  };
}

/** ตัวดึงข้อมูล ER จาก NYFlow Link: แยกจาก HiWin ไม่โยน error และคงความลับของคีย์ */
export function createErLink({ key, mode, now, log, every, url = ER_LINK_URL, get = fetch }) {
  let todayCache = null, weekCache = null, failing = false;
  const freshToday = () => Boolean(todayCache)
    && todayCache.at.slice(0, 10) === now().slice(0, 10)
    && Date.now() - todayCache.ms <= 3 * every * 6e4;

  async function pull(from, until, { round }) {
    const target = `${url}?from=${encodeURIComponent(from)}&until=${encodeURIComponent(until)}`;
    const r = await get(target, {
      headers: { Authorization: "Bearer " + key },
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    });
    const body = r.ok ? await r.json() : null;
    const raw = body ? parseErLink(body, from, until) : null;
    if (!raw) throw Object.assign(new Error("bad answer"), { code: r.ok ? "BAD_ANSWER" : "HTTP_" + r.status });
    return { raw, masked: await maskErLink(raw, { round }), full: fullErLink(raw) };
  }

  return {
    async refreshToday(day = now().slice(0, 10)) {
      if (!key) return;
      const at = now();
      try {
        const res = await pull(day, day, { round: mode !== "exact" });
        todayCache = { at, ms: Date.now(), day, ...res };
        if (failing) log("er_link_recovered");
        failing = false;
      } catch (e) {
        if (!failing) log("er_link_failed", { code: e.code || e.cause?.code || e.name || "UNKNOWN" });
        failing = true;
      }
    },
    async refreshWeek(from, until) {
      if (!key || !from || !until) return;
      if (weekCache && weekCache.from === from && weekCache.until === until) return;
      const at = now();
      try {
        const res = await pull(from, until, { round: false });
        weekCache = { at, ms: Date.now(), from, until, ...res };
      } catch (e) {
        log("er_link_week_failed", { code: e.code || e.cause?.code || e.name || "UNKNOWN" });
      }
    },
    async fetchPeriod(period) {
      if (!key) return { masked: { on: false }, full: { on: false } };
      const at = now();
      try {
        const res = await pull(period.from, period.until, { round: roughPeriod(period) && mode !== "exact" });
        return {
          masked: { on: true, ok: true, at, ...res.masked },
          full: { on: true, ok: true, at, ...res.full },
        };
      } catch (e) {
        log("er_link_period_failed", { code: e.code || e.cause?.code || e.name || "UNKNOWN" });
        return { masked: { on: true, ok: false }, full: { on: true, ok: false } };
      }
    },
    view(kind) {
      if (!key) return { on: false };
      if (kind === "week") {
        return weekCache ? { on: true, ok: true, at: weekCache.at, ...weekCache.masked } : { on: true, ok: false };
      }
      const ok = freshToday();
      return ok ? { on: true, ok: true, at: todayCache.at, ...todayCache.masked } : { on: true, ok: false };
    },
    viewFull(kind) {
      if (!key) return { on: false };
      if (kind === "week") {
        return weekCache ? { on: true, ok: true, at: weekCache.at, ...weekCache.full } : { on: true, ok: false };
      }
      const ok = freshToday();
      return ok ? { on: true, ok: true, at: todayCache.at, ...todayCache.full } : { on: true, ok: false };
    },
  };
}
