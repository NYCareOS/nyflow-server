// ทะเบียนกล่องสแกน: แต่ละกล่องมีชื่อ ห้อง IP จอ และรหัสของตัวเอง แก้ได้โดยไม่เริ่มระบบใหม่
// scan-boxes.json เก็บเฉพาะลายนิ้วมือของรหัส (SHA-256 ของค่าสุ่ม 99 บิต) ไม่มี HN และไม่มีรหัสจริง
import path from "node:path";
import net, { isIPv4 } from "node:net";
import { createHash, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { ROOMS, readJson, writeSafe } from "./scan.mjs";

const LETTERS = "abcdefghjkmnpqrstuvwxyz23456789"; // ไม่มี i l o 0 1 ที่อ่านสับสนตอนพิมพ์ในหน้าตั้งค่ากล่อง
const AUDIT = 200, STRANGERS = 10, SILENT = 2 * 60000; // ไม่ตอบครบ 2 นาทีจึงเตือน Wi-Fi สะดุดสั้น ๆ ไม่นับ
const hash = s => createHash("sha256").update(String(s ?? "")).digest("hex");
const newKey = () => Array.from({ length: 5 }, () => Array.from({ length: 4 }, () => LETTERS[randomInt(LETTERS.length)]).join("")).join("-");
export class BoxError extends Error {}
const no = msg => { throw new BoxError(msg); };

function clean({ name, room, ip, screens }) {
  name = String(name ?? "").trim(); ip = String(ip ?? "").trim();
  screens = [...new Set((Array.isArray(screens) ? screens : String(screens ?? "").split(",")).map(s => String(s).trim()).filter(Boolean))];
  if (!name || name.length > 40 || /[\x00-\x1f]/.test(name)) no("ใส่ชื่อกล่อง ไม่เกิน 40 ตัว");
  if (!ROOMS.includes(room)) no("เลือกห้อง");
  if (!isIPv4(ip) || ip.startsWith("127.")) no("IP กล่องไม่ถูกต้อง เช่น 192.168.30.149");
  if (screens.length > 10 || screens.some(s => !isIPv4(s))) no("IP จอไม่ถูกต้อง ถ้ามีหลายจอให้คั่นด้วย ,");
  return { name, room, ip, screens };
}

/** ipLock=false มีไว้ให้ชุดทดสอบเทียบ "รหัสอย่างเดียว" กับ "รหัสคู่ IP" เท่านั้น */
export function createBoxes({ dir, envIps = [], now = Date.now, ipLock = true, log = () => {} }) {
  const FILE = path.join(dir, "scan-boxes.json");
  let state = readJson(FILE, { boxes: [], audit: [] });
  const live = new Map(), strangers = new Map(), startedAt = now(); // สถานะล่าสุดอยู่ในแรม เริ่มระบบใหม่แล้วนับใหม่
  const seen = id => { if (!live.has(id)) live.set(id, { scanAt: null, fault: null, clash: null, up: null, since: null, told: false }); return live.get(id); };
  // since = เวลาที่กล่องตอบครั้งล่าสุด (ถ้ายังไม่เคยตอบ = เวลาที่เริ่มตรวจ)
  const silent = s => s.up === false && now() - s.since >= SILENT;
  const answer = (b, up) => {
    const s = seen(b.id);
    if (up && s.told) log("box_back", { box: b.name, room: b.room, minutes: Math.round((now() - s.since) / 60000) });
    if (up) s.told = false;
    s.up = up; s.since = up ? now() : s.since ?? now();
    if (silent(s) && !s.told) { s.told = true; log("box_silent", { box: b.name, room: b.room }); } // หนึ่งครั้งต่อเหตุ
  };
  const get = (next, id) => next.boxes.find(b => b.id === id) ?? no("ไม่พบกล่องนี้ โหลดหน้าใหม่แล้วลองอีกครั้ง");
  const free = (next, box) => {
    if (next.boxes.some(b => b.id !== box.id && b.ip === box.ip)) no(`IP ${box.ip} ใช้กับกล่องอื่นอยู่แล้ว`);
    if (next.boxes.some(b => b.id !== box.id && b.name === box.name)) no("ชื่อนี้มีแล้ว ใช้ชื่ออื่น");
  };
  const byKey = key => { // ไล่ทุกกล่องเสมอ เวลาตอบจึงไม่บอกว่าตรงกับตัวไหน
    const h = Buffer.from(hash(key)); let hit = null;
    for (const b of state.boxes) if (timingSafeEqual(h, Buffer.from(b.key))) hit = b;
    return hit;
  };

  const actions = {
    add(next, x) { const key = newKey(), b = { id: randomUUID(), ...clean(x), on: true, key: hash(key) }; free(next, b); next.boxes.push(b); return { b, key, what: "เพิ่มกล่อง" }; },
    edit(next, x) { const b = get(next, x.id); Object.assign(b, clean({ ...b, ...x })); free(next, b); return { b, what: "แก้ข้อมูล" }; },
    off(next, x) { const b = get(next, x.id); b.on = false; return { b, what: "ปิดกล่อง" }; },
    on(next, x) { const b = get(next, x.id); b.on = true; return { b, what: "เปิดกล่อง" }; },
    // เปลี่ยนเครื่อง: ชื่อ ห้อง และจอคงเดิม รหัสเดิมใช้ไม่ได้ทันที
    replace(next, x) { const b = get(next, x.id), key = newKey(); Object.assign(b, clean({ ...b, ip: x.ip || b.ip }), { key: hash(key), on: true }); free(next, b); return { b, key, what: "เปลี่ยนเครื่องและออกรหัสใหม่" }; },
    remove(next, x) { const b = get(next, x.id); if (b.on) no("ปิดกล่องก่อนแล้วค่อยลบ"); next.boxes = next.boxes.filter(y => y !== b); return { b, what: "ลบกล่อง" }; },
  };

  return {
    rooms: () => ROOMS.filter(r => state.boxes.some(b => b.room === r)),
    at: ip => state.boxes.find(b => b.ip === ip),

    /** คืน {box, deny} หรือ null เมื่อรหัสนี้ไม่ใช่ของกล่องในทะเบียน */
    match(ip, key) {
      const box = byKey(key);
      if (!box) return null;
      return { box, deny: !box.on ? "off" : ipLock && box.ip !== ip ? "ip" : null };
    },
    ok(box) { answer(box, true); Object.assign(seen(box.id), { scanAt: now(), fault: null }); },
    /** clash = มีเครื่องอื่นใช้รหัสของกล่องนี้ (IP เปลี่ยนเอง หรือรหัสหลุด) ค้างไว้จน IT ตัดสิน แม้กล่องเดิมสแกนต่อได้ */
    fault(box, why, ip) { if (why === "ip") seen(box.id).clash = { ip, at: now() }; else seen(box.id).fault = { why, at: now() }; },
    /** IP ที่ไม่อยู่ในทะเบียน: จดไว้ให้ IT เห็นตอนเพิ่มกล่อง */
    stranger(ip) {
      strangers.delete(ip); strangers.set(ip, now());
      if (strangers.size > STRANGERS) strangers.delete(strangers.keys().next().value);
    },
    /** จอที่ผูกกับกล่องเห็นเฉพาะกล่องของตัวเอง; คืน null เมื่อ IP นี้ไม่ใช่จอในทะเบียน */
    screen(ip) {
      const mine = state.boxes.filter(b => b.screens.includes(ip));
      return mine.length ? { rooms: [...new Set(mine.map(b => b.room))], ids: new Set(mine.map(b => b.id)) } : null;
    },

    change(who, x) {
      if (!Object.hasOwn(actions, x?.action)) no("ไม่รู้จักคำสั่งนี้");
      const next = structuredClone(state), { b, key, what } = actions[x.action](next, x);
      next.audit = [{ at: now(), who, what, box: b.name }, ...next.audit].slice(0, AUDIT);
      writeSafe(FILE, next); // เขียนไม่ได้ = โยนข้อผิดพลาด ทะเบียนในแรมไม่เปลี่ยน
      state = next;
      if (["edit", "replace", "remove", "on"].includes(x.action)) live.delete(b.id);
      strangers.delete(b.ip);
      return { id: b.id, ...(key && { key }) };
    },

    /** admin=false (ห้องยาที่ดูอย่างเดียว) ได้เฉพาะสถานะกล่อง ไม่ได้ประวัติ IP แปลก และค่าใน .env */
    view: (admin = true) => ({
      startedAt,
      boxes: state.boxes.map(({ key, ...b }) => { const { told, ...s } = seen(b.id); return { ...b, ...s, silent: b.on && silent(s) }; }),
      ...(admin && { envIps, strangers: [...strangers].map(([ip, at]) => ({ ip, at })).reverse(), audit: state.audit.slice(0, 20) }),
    }),

    /**
     * กล่องรุ่นปัจจุบันส่งข้อมูลเฉพาะตอนสแกน จึงดูจากการส่งไม่ได้ว่าเปิดอยู่ไหม
     * ลองต่อพอร์ตที่กล่องไม่ได้เปิด: ตอบปฏิเสธ = เปิดอยู่, เงียบ = ไม่ตอบ ไม่ต้องแก้โปรแกรมกล่อง
     */
    async probe({ port = 9, wait = 3000 } = {}) {
      await Promise.all(state.boxes.filter(b => b.on).map(async b => {
        const up = await new Promise(done => {
          const s = net.connect({ host: b.ip, port }), end = v => { s.destroy(); done(v); };
          s.setTimeout(wait, () => end(false)); s.on("connect", () => end(true)); s.on("error", e => end(e.code === "ECONNREFUSED" || e.code === "ECONNRESET"));
        });
        if (state.boxes.some(x => x.id === b.id && x.ip === b.ip && x.on)) answer(b, up);
      }));
    },
  };
}

/** SCAN_ADMINS และ SCAN_VIEWERS = ชื่อ:รหัส,ชื่อ:รหัส แต่ละคนมีรหัสของตัวเอง ประวัติจึงบอกได้ว่าใครแก้ */
export function createPeople(admins, viewers, viewPassword, now = Date.now) {
  const read = (k, list) => String(list ?? "").split(",").map(s => s.trim()).filter(Boolean).map(s => {
    const i = s.indexOf(":"), name = s.slice(0, i), pass = s.slice(i + 1);
    if (!/^[A-Za-z0-9_-]{2,20}$/.test(name) || pass.length < 12) throw Error(`${k} ต้องเป็น ชื่ออังกฤษ:รหัสอย่างน้อย 12 ตัว คั่นด้วย ,`);
    if (pass === viewPassword) throw Error(`${k} ต้องไม่ใช้รหัสเดียวกับ VIEW_PASSWORD`);
    return { name, pass, admin: k === "SCAN_ADMINS" };
  });
  const people = [...read("SCAN_ADMINS", admins), ...read("SCAN_VIEWERS", viewers)];
  if (new Set(people.map(p => p.name)).size < people.length || new Set(people.map(p => p.pass)).size < people.length) throw Error("SCAN_ADMINS และ SCAN_VIEWERS แต่ละคนต้องใช้ชื่อและรหัสคนละค่า");
  if (people.length && !people.some(p => p.admin)) throw Error("ใส่ SCAN_VIEWERS แล้วต้องมี SCAN_ADMINS อย่างน้อย 1 คน");
  const known = new Map(people.map(p => [p.name, { who: { name: p.name, admin: p.admin }, key: Buffer.from(hash(p.pass)), wrong: [] }]));
  return {
    on: known.size > 0,
    /** คืน {name, admin}, null = ไม่ผ่าน, false = ชื่อนี้ใส่ผิดบ่อยเกินไป (นับแยกชื่อ คนดูใส่ผิดจึงไม่ล็อก IT ออก) */
    who(header) {
      const [, code] = /^Basic ([A-Za-z0-9+/=]+)$/i.exec(header || "") || [], text = Buffer.from(code || "", "base64").toString("utf8"), i = text.indexOf(":");
      const p = i > 0 && known.get(text.slice(0, i));
      if (!p) return null;
      p.wrong = p.wrong.filter(t => now() - t < 6e4);
      if (p.wrong.length >= 10) return false;
      if (timingSafeEqual(Buffer.from(hash(text.slice(i + 1))), p.key)) return p.who;
      p.wrong.push(now());
      return null;
    },
  };
}
