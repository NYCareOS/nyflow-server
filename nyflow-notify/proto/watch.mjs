#!/usr/bin/env node
// วิธี B: ผู้เฝ้าอยู่คนละเครื่อง ถาม /health ของ Notify และเครื่องช่วยส่งทุก 1 นาที แล้วเตือนบนจอเครื่องนั้น
// node proto/watch.mjs http://<notify>:8095 http://<relay>:8096
// ต้นแบบ: ตอนนี้พอร์ต Notify เปิดเฉพาะในเครื่องตัวเอง ถ้าใช้จริงต้องเปิดให้เครื่องเฝ้าเครื่องเดียว
import { pathToFileURL } from "node:url";

export function createWatch({ notifyUrl, relayUrl, now = Date.now, confirm = 3, staleMs = 5 * 60_000, queueMs = 10 * 60_000 }) {
  const seen = new Map();
  let queueSince = null;
  const get = async (url) => {
    const r = await fetch(`${url}/health`, { signal: AbortSignal.timeout(3_000) });
    if (!r.ok) throw new Error(String(r.status));
    return r.json();
  };
  return async function check() {
    const bad = new Set();
    try {
      const h = await get(notifyUrl), s = h.scheduler;
      if (!s?.lastCollectAt || now() - Date.parse(s.lastCollectAt) > staleMs || now() - Date.parse(s.lastWorkerTickAt) > staleMs) bad.add("Notify เปิดอยู่แต่หยุดทำงาน");
      if (s?.consecutiveCollectErrors >= 3) bad.add("Notify ทำงานไม่สำเร็จ");
      queueSince = h.outbox_backlog - h.outbox_held > 0 ? (queueSince ?? now()) : null;
      if (queueSince !== null && now() - queueSince > queueMs) bad.add("ข้อความค้างส่ง");
    } catch { bad.add("ติดต่อ Notify ไม่ได้"); }
    try { await get(relayUrl); } catch { bad.add("ติดต่อเครื่องช่วยส่งไม่ได้"); }
    for (const k of seen.keys()) if (!bad.has(k)) seen.delete(k);
    for (const k of bad) seen.set(k, (seen.get(k) ?? 0) + 1);
    return [...seen].filter(([, n]) => n >= confirm).map(([k]) => k); // ติดกันหลายรอบก่อน กันเตือนตอนรีสตาร์ตสั้น ๆ
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const check = createWatch({ notifyUrl: process.argv[2], relayUrl: process.argv[3], confirm: Number(process.env.WATCH_CONFIRM || 3) });
  let last = "";
  const loop = async () => {
    const bad = await check(), t = new Date().toLocaleTimeString("th-TH");
    if (bad.join() !== last) console.log(bad.length ? `\x07${t} 🔴 ${bad.join(" / ")}` : `${t} 🟢 ปกติ`);
    last = bad.join();
  };
  await loop(); setInterval(loop, Number(process.env.WATCH_EVERY_MS || 60_000));
}
