// นำเข้าไฟล์สแกนเก่าของห้องยา (scan-*.csv หรือ view-all.csv) จากหน้า /boxes ใช้กติกาจับคู่เดียวกับการสแกนสด
// HN อยู่ในแรมเฉพาะตอนตรวจไฟล์ ผลที่รอบันทึกและ scan-imports.json มีแค่ยอดรวมกับประวัติว่าใครนำเข้าวันไหน
import path from "node:path";
import { randomUUID } from "node:crypto";
import { parseThai, readJson, summarize, thaiSec, writeSafe } from "./scan.mjs";
import { SQL, decide } from "./match.mjs";

const MIN = 6e4, HOUR = 36e5, ROOM = "pharmacy", REPEAT = 10 * MIN, SKEW = 2 * MIN, WINDOW = 12 * HOUR; // ตรงกับ scan.mjs และ match.mjs
const HOLD = 15 * MIN, HISTORY = 200, CHUNK = 500;
export const MAX_BODY = 3 * 1024 * 1024, MAX_SCANS = 20000, MAX_FILES = 400;
export class ImportError extends Error { constructor(message, status = 400) { super(message); this.status = status; } }
const no = (msg, status) => { throw new ImportError(msg, status); };
const dayOf = at => thaiSec(at).slice(0, 10), few = v => (v > 0 && v < 5 ? -1 : v);

/** คืน {scans, broken} เรียงตามเวลา แถวที่อ่านไม่ได้ (เช่น QR ทดลอง) นับไว้แต่ไม่ใช้ */
export function readScans(files) {
  if (!Array.isArray(files) || !files.length || files.some(f => typeof f?.text !== "string")) no("เลือกไฟล์ก่อน");
  if (files.length > MAX_FILES) no(`เลือกได้ไม่เกิน ${MAX_FILES} ไฟล์ต่อครั้ง`);
  const scans = [], ids = new Set(); let broken = 0;
  for (const f of files) {
    const [head, ...lines] = f.text.replace(/^\uFEFF/, "").split(/\r?\n/), view = head === "HN,date,time,station";
    if (!view && head !== "hn,dispensed_at,station,scan_id") no(`ไฟล์ ${String(f.name ?? "").slice(0, 80)} ไม่ใช่ไฟล์สแกน หรือเคยถูกบันทึกทับด้วย Excel ใช้ไฟล์ต้นฉบับจากคอมห้องยา`);
    for (const line of lines) {
      if (!line) continue;
      const c = line.split(","), hn = view ? c[0].replace(/^="(\d+)"$/, "$1") : c[0], at = parseThai(view ? `${c[1]} ${c[2]}` : c[1]), id = view ? "" : c[3];
      if (c.length !== 4 || !/^[0-9]{1,6}$/.test(hn) || !+hn || at === null) { broken++; continue; }
      if (id && ids.has(id)) continue;
      if (id) ids.add(id);
      scans.push({ id: "", room: ROOM, hn: hn.replace(/^0+/, ""), at });
    }
  }
  if (!scans.length) no("ไม่พบรายการสแกนที่อ่านได้ในไฟล์ ถ้าเคยบันทึกทับด้วย Excel ให้ใช้ไฟล์ต้นฉบับ");
  return { scans: scans.sort((a, b) => a.at - b.at), broken };
}

export function createImports({ dir, store, withDb, now = Date.now, limit = 3 * MIN }) {
  const FILE = path.join(dir, "scan-imports.json");
  let list = readJson(FILE, []), busy = false, held = null; // held = ผลที่รอกดบันทึก มีแค่ยอดรวม อยู่ในแรม
  const save = next => { writeSafe(FILE, next); list = next; };

  async function match(scans) {
    const days = {}, seen = new Map(), taken = new Set(), fresh = { isUsed: () => false }, end = now() + limit;
    for (let i = 0; i < scans.length; i += CHUNK) await withDb(async q => { // แบ่งรอบ ไม่ถือการเชื่อมต่อกับฐานสำรองค้างไว้นาน
      if (!i) { // ฐานสำรองต้องตามเลยสแกนล่าสุดแล้ว ไม่งั้นทุกคนจะกลายเป็นหาใบยาไม่พบ
        const last = scans.at(-1).at, until = thaiSec(Math.min(now(), last + 96 * HOUR));
        const [{ t }] = await q(SQL.latest[ROOM], [thaiSec(last - WINDOW), until, thaiSec(last), until]);
        if (parseThai(t) === null) no(`ฐานสำรอง HiWin ยังไม่มีใบยาหลังวันที่ ${dayOf(last)} จึงยังจับคู่ไม่ได้ ให้ IT ตรวจฐานสำรองก่อน`, 503);
      }
      for (const x of scans.slice(i, i + CHUNK)) {
        if (now() > end) no("ใช้เวลานานเกินไป เลือกไฟล์ให้น้อยลงแล้วลองใหม่", 503);
        const d = days[dayOf(x.at)] ??= { w: [], miss: 0, bad: 0, dup: 0, amb: 0, total: [] };
        if (x.at - (seen.get(x.hn) ?? -Infinity) < REPEAT) continue; // สแกนซ้ำใน 10 นาที
        seen.set(x.hn, x.at);
        const r = decide(fresh, taken, x, await q(SQL[ROOM], [x.hn, thaiSec(x.at - WINDOW), thaiSec(x.at + SKEW)])) ?? { miss: true };
        (r.keys || []).forEach(k => taken.add(k.join("|")));
        if (r.wait !== undefined) { d.w.push(r.wait); d.total.push(r.total); } else d[r.amb ? "amb" : r.miss ? "miss" : r.bad ? "bad" : "dup"]++;
      }
    });
    return days;
  }

  return {
    any: () => list.some(x => !x.undone),
    view: () => list.slice(0, 20),

    /** ตรวจไฟล์และจับคู่ ยังไม่เขียนอะไร คืนยอดรายวันที่ซ่อน 1-4 แล้ว */
    async preview(who, files) {
      if (busy) no("มีการตรวจไฟล์อยู่ รอให้เสร็จก่อน", 409);
      busy = true; held = null;
      try {
        const { scans, broken } = readScans(files), skipped = {};
        const use = scans.filter(x => { const d = dayOf(x.at), why = skipped[d] ?? store.whyNot(d); if (why) skipped[d] = why; return !why; });
        if (use.length > MAX_SCANS) no(`มี ${use.length.toLocaleString("en-US")} รายการ เกิน ${MAX_SCANS.toLocaleString("en-US")} ต่อครั้ง เลือกไฟล์รายวันให้น้อยลง`);
        const raw = use.length ? await match(use) : {}, days = {}, rows = [];
        for (const [day, { amb, total, ...x }] of Object.entries(raw)) {
          const sum = summarize(x), left = x.miss + x.bad + x.dup + amb, all = left + x.w.length;
          days[day] = { sum, unsure: few(amb), total: total.sort((a, b) => a - b) };
          rows.push({ day, n: sum.n, med: sum.med, p80: sum.p80, left: few(left), low: all >= 10 && x.w.length < all / 2 });
        }
        if (rows.length) held = { id: randomUUID(), who, at: now(), days };
        return { id: held?.id ?? null, rows, skipped: Object.entries(skipped).map(([day, why]) => ({ day, why })), broken };
      } finally { busy = false; }
    },

    save(who, id) {
      if (!held || held.id !== id || held.who !== who || now() - held.at > HOLD) no("ผลที่ตรวจไว้หมดอายุแล้ว เลือกไฟล์แล้วตรวจใหม่", 409);
      const { days } = held, names = Object.keys(days).sort();
      if (names.some(d => store.whyNot(d))) no("ยอดของบางวันเปลี่ยนไประหว่างรอ เลือกไฟล์แล้วตรวจใหม่", 409);
      const before = list, item = { id, at: now(), who, days: names };
      // จดประวัติก่อนเสมอ ไฟดับกลางทางจึงยังยกเลิกได้ วันเดียวกันอยู่ในประวัติได้ชุดเดียว
      save([item, ...list.map(x => (x.undone ? x : { ...x, days: x.days.filter(d => !days[d]) })).filter(x => x.days.length)].slice(0, HISTORY));
      try { store.addDays(ROOM, days); } catch (e) { try { store.dropDays(ROOM, names); save(before); } catch { /* ประวัติยังอยู่ กดยกเลิกซ้ำได้ */ } throw e; }
      held = null;
      return { saved: names.length };
    },

    undo(who, id) {
      const x = list.find(y => y.id === id && !y.undone) ?? no("ไม่พบชุดนี้ หรือยกเลิกไปแล้ว โหลดหน้าใหม่", 409);
      store.dropDays(ROOM, x.days);
      save(list.map(y => (y === x ? { ...x, undone: { at: now(), who } } : y)));
      return { removed: x.days.length };
    },
  };
}
