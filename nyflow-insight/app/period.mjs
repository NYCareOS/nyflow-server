// เลือกช่วงเวลาแบบกำหนดเอง (รายวัน / รายสัปดาห์ / รายเดือน) สำหรับหน้า /details และ /journey
// แคชในแรมเท่านั้น (ไม่เขียนเลขเต็มลงดิสก์), รวมคำขอซ้ำ (single-flight) และจำกัดคำขอพร้อมกันเพื่อไม่ให้ฐานสำรอง HiWin ทำงานหนัก
import { addDays, assertAggregate } from "./report.mjs";
import { hideCounts, lastWeek, openWeek, openWeekOut, pickedWeekOut, roughPeriod, todayOut, weekOut } from "./publish.mjs";

const MIN_DAY = "2020-01-01";
const MIN_MONTH = "2020-01";
const HIST_TTL_MS = 6 * 3600 * 1000;

export class PeriodError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const validDay = s => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + "T00:00:00Z")) && addDays(s, 0) === s;

function nextMonthStart(ym) {
  const [y, m] = ym.split("-").map(Number);
  return m === 12 ? `${String(y + 1).padStart(4, "0")}-01-01` : `${String(y).padStart(4, "0")}-${String(m + 1).padStart(2, "0")}-01`;
}

/** แปลงพารามิเตอร์ ?date=YYYY-MM-DD, ?week=YYYY-MM-DD (วันใดก็ได้ในสัปดาห์) หรือ ?month=YYYY-MM เป็นช่วง [from, to) ที่ตรวจความถูกต้องแล้ว
 *  open: วันแรกที่ข้อมูลยังไม่นิ่ง (คืนสิ้นเดือนนับว่าจบตอนเช้าเหมือนสัปดาห์ ดู PUBLISH_HOUR) */
export function parsePeriod(searchParams, today, open = today) {
  const date = (searchParams.get("date") || "").trim();
  const month = (searchParams.get("month") || "").trim();
  const week = (searchParams.get("week") || "").trim();
  if ([date, week, month].filter(Boolean).length !== 1) {
    throw new PeriodError("ระบุ date (YYYY-MM-DD), week (YYYY-MM-DD) หรือ month (YYYY-MM) อย่างใดอย่างหนึ่ง");
  }
  if (date) {
    if (!validDay(date)) throw new PeriodError("รูปแบบวันที่ไม่ถูกต้อง (ต้องเป็น YYYY-MM-DD)");
    if (date < MIN_DAY) throw new PeriodError("เลือกวันที่ได้ตั้งแต่ปี 2563 (2020-01-01) เป็นต้นไป");
    if (date > today) throw new PeriodError("ไม่สามารถเลือกวันที่ในอนาคตได้");
    return {
      kind: "day",
      key: `day:${date}`,
      label: date,
      from: date,
      to: addDays(date, 1),
      until: date,
      includesToday: date === today,
      partial: date === today,
    };
  }
  if (week) {
    if (!validDay(week)) throw new PeriodError("รูปแบบวันที่ไม่ถูกต้อง (ต้องเป็น YYYY-MM-DD)");
    if (week < MIN_DAY) throw new PeriodError("เลือกสัปดาห์ได้ตั้งแต่ปี 2563 (2020-01-01) เป็นต้นไป");
    const from = addDays(lastWeek(week).until, 1), end = addDays(from, 6);
    if (from > today) throw new PeriodError("ไม่สามารถเลือกสัปดาห์ในอนาคตได้");
    const until = end < today ? end : today;
    return {
      kind: "week",
      key: `week:${from}`,
      label: `week ${from}`,
      from,
      to: addDays(until, 1),
      until,
      includesToday: until === today,
      partial: end >= open,
    };
  }
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new PeriodError("รูปแบบเดือนไม่ถูกต้อง (ต้องเป็น YYYY-MM)");
  if (month < MIN_MONTH) throw new PeriodError("เลือกเดือนได้ตั้งแต่ ม.ค. 2563 (2020-01) เป็นต้นไป");
  const curMonth = today.slice(0, 7);
  if (month > curMonth) throw new PeriodError("ไม่สามารถเลือกเดือนในอนาคตได้");
  const from = `${month}-01`;
  const nextStart = nextMonthStart(month);
  const includesToday = month === curMonth;
  const to = includesToday ? addDays(today, 1) : nextStart;
  const until = addDays(to, -1);
  return {
    kind: "month",
    key: `month:${month}`,
    label: month,
    from,
    to,
    until,
    includesToday,
    partial: until >= open,
  };
}

/** ช่วงของผังคอขวด: วัน สัปดาห์ เดือน แบบเดียวกับหน้าอื่น หรือ month=YYYY-MM&months=3 = 3 เดือนที่จบในเดือนนั้น ต้องเป็นช่วงที่จบแล้ว */
export function parseBottleneckPeriod(searchParams, today, open = today) {
  const months = (searchParams.get("months") || "").trim(), p = parsePeriod(searchParams, today, open);
  if (months && (months !== "3" || p.kind !== "month")) throw new PeriodError("เลือก 3 เดือนได้เมื่อระบุ month และ months=3 เท่านั้น");
  if (p.partial) throw new PeriodError("ช่วงนี้ยังไม่จบ ผังคอขวดดูได้เฉพาะช่วงที่จบแล้ว");
  if (!months) return p;
  const [y, m] = p.label.split("-").map(Number), from = new Date(Date.UTC(y, m - 3, 1)).toISOString().slice(0, 10);
  if (from < MIN_DAY) throw new PeriodError("เลือก 3 เดือนได้ตั้งแต่ ม.ค.–มี.ค. 2563 เป็นต้นไป");
  return { ...p, kind: "quarter", key: `quarter:${p.label}`, label: `3 months to ${p.label}`, from };
}

/** แคชและตัวคุมคำขอช่วงเวลาแบบกำหนดเอง (อยู่ในแรมเท่านั้น ไม่เขียนไฟล์) */
export function createPeriodStore({
  queryReport,
  queryJourney,
  queryErLink = null,
  queryBottleneck = null,
  mode = "round5",
  words,
  everyMinutes = 5,
  maxEntries = 24,
  maxConcurrent = 1,
  now = Date.now,
} = {}) {
  const reportCache = new Map();
  const journeyCache = new Map();
  const bottleneckCache = new Map();
  const inFlight = new Map();
  let running = 0;

  const ttlFor = period => (period.partial ? Math.max(1, everyMinutes) * 60 * 1000 : HIST_TTL_MS);

  const readCache = (cache, key) => {
    const hit = cache.get(key);
    if (!hit) return null;
    if (hit.expiresAt <= now()) {
      cache.delete(key);
      return null;
    }
    // LRU touch
    cache.delete(key);
    cache.set(key, hit);
    return hit.value;
  };

  const writeCache = (cache, key, value, period) => {
    cache.delete(key);
    cache.set(key, { value, expiresAt: now() + ttlFor(period) });
    while (cache.size > maxEntries) {
      const oldest = cache.keys().next().value;
      cache.delete(oldest);
    }
  };

  async function runGuarded(flightKey, work) {
    if (inFlight.has(flightKey)) return inFlight.get(flightKey);
    if (running >= maxConcurrent) {
      throw new PeriodError("ระบบกำลังดึงข้อมูลช่วงอื่นอยู่ รอสักครู่แล้วลองใหม่", 503);
    }
    running++;
    const promise = (async () => {
      try { return await work(); }
      finally {
        running--;
        inFlight.delete(flightKey);
      }
    })();
    inFlight.set(flightKey, promise);
    return promise;
  }

  async function getReportPair(period) {
    const cached = readCache(reportCache, period.key);
    if (cached) return cached;
    return runGuarded("r:" + period.key, async () => {
      const again = readCache(reportCache, period.key);
      if (again) return again;
      const raw = await queryReport(period);
      // คงกติกาปัดเลขเหมือนหน้าวันนี้/สัปดาห์สำหรับชุดปกปิด ส่วนชุดเต็มเก็บเลขตรงในแรมเท่านั้น
      const masked = openWeek(period) ? openWeekOut(raw.masked, mode) : period.kind === "week" ? pickedWeekOut(raw.masked, mode) : roughPeriod(period) ? todayOut(raw.masked, mode) : weekOut(raw.masked, mode);
      assertAggregate(masked, words);
      assertAggregate(raw.full, words);
      const val = { masked, rawMasked: raw.masked, full: raw.full, fetchedAt: raw.fetchedAt || null };
      writeCache(reportCache, period.key, val, period);
      return val;
    });
  }

  async function getJourneyPair(period) {
    const cached = readCache(journeyCache, period.key);
    if (cached) return cached;
    const rep = await getReportPair(period);
    return runGuarded("j:" + period.key, async () => {
      const again = readCache(journeyCache, period.key);
      if (again) return again;
      const rough = roughPeriod(period), merge = rough && mode !== "exact";
      const [raw, erLink] = await Promise.all([
        queryJourney(period, rep.rawMasked, merge),
        queryErLink ? queryErLink(period).catch(() => ({ masked: { on: true, ok: false }, full: { on: true, ok: false } })) : Promise.resolve(null),
      ]);
      const masked = openWeek(period) ? openWeekOut(raw.masked, mode) : rough ? todayOut(raw.masked, mode) : raw.masked;
      if (masked) assertAggregate(masked, words);
      if (raw.full) assertAggregate(raw.full, words);
      if (erLink?.masked) assertAggregate(erLink.masked, words);
      if (erLink?.full) assertAggregate(erLink.full, words);
      const val = {
        masked,
        full: raw.full,
        erLinkMasked: (merge && openWeek(period) ? hideCounts(erLink?.masked) : erLink?.masked) || { on: false },
        erLinkFull: erLink?.full || { on: false },
        fetchedAt: raw.fetchedAt || rep.fetchedAt || null,
      };
      writeCache(journeyCache, period.key, val, period);
      return val;
    });
  }

  async function getBottleneckPair(period) {
    const cached = readCache(bottleneckCache, period.key);
    if (cached) return cached;
    return runGuarded("b:" + period.key, async () => {
      const val = await queryBottleneck(period);
      assertAggregate(val.masked, words);
      assertAggregate(val.full, words);
      writeCache(bottleneckCache, period.key, val, period);
      return val;
    });
  }

  return {
    getReportPair,
    getJourneyPair,
    getBottleneckPair,
    clear() { reportCache.clear(); journeyCache.clear(); bottleneckCache.clear(); },
  };
}
