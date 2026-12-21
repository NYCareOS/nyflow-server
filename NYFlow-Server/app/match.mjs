// จับคู่ HN ที่สแกนกับฐานสำรอง ด้วยบัญชีอ่านอย่างเดียวแยกจากบัญชียอดรวม (nyflow_ro)
import { thaiSec, parseThai } from "./scan.mjs";

const MIN = 6e4, HOUR = 36e5, SKEW = 2 * MIN;
export const SETTLE = 60 * MIN; // ฐานตามทันแล้วแต่ยังหาไม่พบนานเท่านี้ = จับคู่ไม่ได้
export const SQL = {
  latest: "SELECT DATE_FORMAT(MAX(vstdttm),'%Y-%m-%d %H:%i:%s') t FROM ovst WHERE vstdttm >= ? AND vstdttm <= ?",
  // ใบยาที่พิมพ์ก่อนสแกน ของ visit วันเดียวกันหรือไม่เกิน 12 ชม.
  pharmacy: `SELECT p.prscno k, DATE_FORMAT(MIN(pp.prtdttm),'%Y-%m-%d %H:%i:%s') t FROM ovst o JOIN prsc p ON p.vn=o.vn JOIN prscpoint pp ON pp.prscno=p.prscno
    WHERE o.hn = ? AND o.vstdttm >= ? AND o.vstdttm <= ? GROUP BY p.prscno ORDER BY t DESC LIMIT 50`,
  er: `SELECT o.vn k, DATE_FORMAT(o.vstdttm,'%Y-%m-%d %H:%i:%s') t FROM ovst o
    WHERE o.hn = ? AND o.vstdttm >= ? AND o.vstdttm <= ? AND o.cln = '20100' ORDER BY t DESC LIMIT 50`,
};

const decide = (store, taken, x, rows) => {
  const ready = rows.filter(r => parseThai(r.t) !== null && parseThai(r.t) <= x.at + SKEW);
  if (!ready.length) return null;
  const fresh = ready.filter(r => !store.isUsed(x.room, r.k) && !taken.has(`${x.room}|${r.k}`));
  if (!fresh.length) return { id: x.id, dup: true };
  const ms = x.at - parseThai(fresh[0].t), keys = ready.map(r => [x.room, r.k]); // 1 สแกน = ยาทุกใบที่พร้อมแล้ว ใช้เวลาของใบล่าสุด
  return ms < 0 ? { id: x.id, bad: true, keys } : { id: x.id, wait: Math.round(ms / MIN), keys };
};

/** ทำ 1 รอบ: จับคู่เฉพาะเมื่อฐานสำรองมีรายการใหม่กว่าเวลาสแกน ไม่งั้นอาจได้ใบยาเก่าผิดใบ */
export async function matchOnce({ store, withDb, now = Date.now }) {
  const list = [...store.pending()].sort((a, b) => a.at - b.at), t = now(), results = [], taken = new Set();
  if (list.length) await withDb(async q => {
    const [{ t: newest }] = await q(SQL.latest, [thaiSec(list[0].at), thaiSec(t)]), upTo = newest ? parseThai(newest) : 0;
    for (const x of list) {
      if (upTo <= x.at) continue;
      const from = Math.min(parseThai(thaiSec(x.at).slice(0, 10) + " 00:00:00"), x.at - 12 * HOUR);
      const r = decide(store, taken, x, await q(SQL[x.room], [x.hn, thaiSec(from), thaiSec(x.at + SKEW)])) || (t - x.at >= SETTLE ? { id: x.id, miss: true } : null);
      if (!r) continue;
      results.push(r);
      (r.keys || []).forEach(k => taken.add(k.join("|")));
    }
  }).catch(e => { if (results.length) store.settle(results); throw e; }); // ฐานหลุดกลางทาง: เก็บที่จับคู่ได้แล้ว
  store.settle(results);
  return results.length;
}

/** วนทุก 1 นาที; ฐานมีปัญหาจะเว้นห่างขึ้นถึง 15 นาที */
export function startMatching({ store, withDb, log }) {
  let fails = 0;
  (async function loop() {
    try { const done = await matchOnce({ store, withDb }); if (fails) log("scan_match_recovered"); fails = 0; if (done) log("scan_matched", { waiting: store.pending().length }); }
    catch (e) { fails++; log("scan_match_failed", { code: e.code || "UNKNOWN", ...(e.privileges && { privileges: e.privileges }) }); try { store.settle([]); } catch { /* ตัดรายการหมดอายุรอบหน้า */ } }
    setTimeout(loop, Math.min(15, 2 ** fails) * MIN);
  })();
  return { failing: () => fails > 0 };
}
