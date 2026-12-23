// จับคู่ HN ที่สแกนกับฐานสำรอง ด้วยบัญชีอ่านอย่างเดียวแยกจากบัญชียอดรวม (nyflow_ro)
import { thaiSec, parseThai } from "./scan.mjs";

const MIN = 6e4, HOUR = 36e5, SKEW = 2 * MIN, WINDOW = 12 * HOUR; // visit ต้องลงทะเบียนไม่เกิน 12 ชม. ก่อนสแกน นับข้ามเที่ยงคืนได้
export const SETTLE = 60 * MIN; // ฐานตามทันแล้วแต่ยังหาไม่พบนานเท่านี้ = จับคู่ไม่ได้
export const SQL = {
  // ฐานสำรองตามถึงไหนแล้ว ดูจากข้อมูลชนิดเดียวกับที่ห้องนั้นใช้: ห้องยา = ใบยาที่พิมพ์, ER = การลงทะเบียน
  latest: {
    pharmacy: `SELECT DATE_FORMAT(MAX(pp.prtdttm),'%Y-%m-%d %H:%i:%s') t FROM ovst o JOIN prsc p ON p.vn=o.vn JOIN prscpoint pp ON pp.prscno=p.prscno
      WHERE o.vstdttm >= ? AND o.vstdttm <= ? AND pp.prtdttm >= ? AND pp.prtdttm <= ?`,
    er: "SELECT DATE_FORMAT(MAX(vstdttm),'%Y-%m-%d %H:%i:%s') t FROM ovst WHERE vstdttm >= ? AND vstdttm <= ? AND vstdttm >= ? AND vstdttm <= ?",
  },
  // v = visit, vt = เวลาลงทะเบียน; ห้องยาคืน visit ที่ยังไม่มีใบยาด้วย จะได้รู้ว่ามี visit ใหม่กว่าใบยาที่เจอหรือไม่
  pharmacy: `SELECT o.vn v, DATE_FORMAT(o.vstdttm,'%Y-%m-%d %H:%i:%s') vt, p.prscno k, DATE_FORMAT(MIN(pp.prtdttm),'%Y-%m-%d %H:%i:%s') t
    FROM ovst o LEFT JOIN prsc p ON p.vn=o.vn LEFT JOIN prscpoint pp ON pp.prscno=p.prscno
    WHERE o.hn = ? AND o.vstdttm >= ? AND o.vstdttm <= ? GROUP BY o.vn, o.vstdttm, p.prscno ORDER BY vt DESC, t DESC, k DESC LIMIT 200`,
  er: `SELECT o.vn v, DATE_FORMAT(o.vstdttm,'%Y-%m-%d %H:%i:%s') vt, o.vn k, DATE_FORMAT(o.vstdttm,'%Y-%m-%d %H:%i:%s') t FROM ovst o
    WHERE o.hn = ? AND o.vstdttm >= ? AND o.vstdttm <= ? AND o.cln = '20100' ORDER BY t DESC, k DESC LIMIT 200`,
};

/** เลือกใบยา/visit ของสแกนนี้ ข้อมูลเดียวกันได้ผลเดียวกันเสมอ ถ้าเป็นไปได้มากกว่า 1 visit ให้พักไว้ (amb) ไม่เดา */
export const decide = (store, taken, x, rows) => {
  const real = r => r.k !== null && !["", "0"].includes(String(r.k).trim()), order = (a, b) => parseThai(b.t) - parseThai(a.t) || (String(a.k) < String(b.k) ? 1 : -1);
  const ready = rows.filter(r => real(r) && parseThai(r.t) !== null && parseThai(r.t) <= x.at + SKEW).sort(order);
  if (!ready.length) return null;
  const fresh = ready.filter(r => !store.isUsed(x.room, r.k) && !taken.has(`${x.room}|${r.k}`));
  if (!fresh.length) return { id: x.id, dup: true };
  const same = r => String(r.v) === String(fresh[0].v), hasReady = new Set(ready.map(r => String(r.v)));
  const newer = rows.some(r => !same(r) && !hasReady.has(String(r.v)) && parseThai(r.vt) >= parseThai(fresh[0].vt)); // มาครั้งใหม่แล้วแต่ยังไม่มีใบยา
  if (newer || !fresh.every(same)) return { id: x.id, amb: true };
  const ms = x.at - parseThai(fresh[0].t), keys = ready.map(r => [x.room, r.k]); // 1 สแกน = ยาทุกใบที่พร้อมแล้ว ใช้เวลาของใบล่าสุด
  const total = Math.max(0, Math.round((x.at - parseThai(fresh[0].vt)) / MIN)); // ลงทะเบียนถึงรับยา คือช่วงที่ใช้เทียบเกณฑ์ 120 นาที
  return ms < 0 ? { id: x.id, bad: true, keys } : { id: x.id, wait: Math.round(ms / MIN), total, keys };
};

/** ทำ 1 รอบ: จับคู่เฉพาะเมื่อฐานสำรองมีรายการใหม่กว่าเวลาสแกน ไม่งั้นอาจได้ใบยาเก่าผิดใบ */
export async function matchOnce({ store, withDb, now = Date.now }) {
  const list = [...store.pending()].sort((a, b) => a.at - b.at), t = now(), results = [], taken = new Set();
  if (list.length) await withDb(async q => {
    const upTo = {};
    for (const x of list) {
      if (upTo[x.room] === undefined) { // list เรียงเวลาแล้ว รายการแรกของห้องจึงเก่าสุด
        const [{ t: newest }] = await q(SQL.latest[x.room], [thaiSec(x.at - WINDOW), thaiSec(t), thaiSec(x.at), thaiSec(t)]);
        upTo[x.room] = parseThai(newest) ?? 0;
      }
      if (upTo[x.room] <= x.at) continue;
      const r = decide(store, taken, x, await q(SQL[x.room], [x.hn, thaiSec(x.at - WINDOW), thaiSec(x.at + SKEW)])) || (t - x.at >= SETTLE ? { id: x.id, miss: true } : null);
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
