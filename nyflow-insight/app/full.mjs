// สิทธิ์ดูเลขเต็มรายบุคคล (ปิดเป็นค่าเริ่มต้น): แยกจากรหัสดู Dashboard ทั่วไป บันทึกประวัติเข้าดู และจำกัดเวลาใช้งาน
// ห้ามเก็บรหัสผ่านจริง เก็บเฉพาะแฮช SHA-256 และบันทึกประวัติแบบไม่มี HN/VN
import fs from "node:fs";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

const COOKIE = "nyflow_full";
const MAX_FAIL = 5;
const FAIL_WINDOW = 60 * 1000;
const AUDIT_LIMIT = 500;
const hash = s => createHash("sha256").update(String(s ?? "")).digest();

/** อ่านรายชื่อผู้มีสิทธิ์ดูเลขเต็ม รูปแบบ ชื่อ:รหัส,ชื่อ:รหัส (เหมือน SCAN_ADMINS) และตัวเลือกอนุญาตบัญชี nyflow เดิม */
export function createFullAuth({ usersEnv, allowViewUser = false, ttlMinutes = 15, viewPassword = "", auditFile = null, now = Date.now, log = () => {} } = {}) {
  const ttl = Number(ttlMinutes);
  if (!(ttl >= 5 && ttl <= 60)) throw new Error("FULL_COUNT_TTL_MINUTES ต้องเป็นตัวเลข 5 ถึง 60 นาที");
  const ttlMs = ttl * 60 * 1000;
  const allowView = allowViewUser === true || String(allowViewUser ?? "").trim().toLowerCase() === "true";

  const list = String(usersEnv ?? "").split(",").map(s => s.trim()).filter(Boolean).map(entry => {
    const i = entry.indexOf(":");
    const name = i > 0 ? entry.slice(0, i) : "";
    const pass = i > 0 ? entry.slice(i + 1) : "";
    if (!/^[A-Za-z0-9_-]{2,24}$/.test(name) || pass.length < 12) {
      throw new Error("FULL_COUNT_USERS ต้องเป็น ชื่ออังกฤษ:รหัสอย่างน้อย 12 ตัว คั่นด้วย ,");
    }
    if (viewPassword && pass === viewPassword) {
      throw new Error("FULL_COUNT_USERS ต้องไม่ใช้รหัสเดียวกับ VIEW_PASSWORD");
    }
    return { name, pass };
  });

  if (new Set(list.map(u => u.name)).size < list.length || new Set(list.map(u => u.pass)).size < list.length) {
    throw new Error("FULL_COUNT_USERS แต่ละคนต้องใช้ชื่อและรหัสคนละค่า");
  }

  const users = new Map(list.map(u => [u.name, { name: u.name, digest: hash(u.pass), wrong: [] }]));
  const sessions = new Map();
  const recent = [];

  const record = (user, event, scope = null) => {
    const entry = { at: new Date(now()).toISOString(), user: String(user || "unknown").slice(0, 24), event, ...(scope ? { scope } : {}) };
    recent.push(entry);
    if (recent.length > AUDIT_LIMIT) recent.shift();
    log("full_" + event, { user: entry.user, ...(scope ? { scope } : {}) });
    if (auditFile) {
      try {
        fs.appendFileSync(auditFile, JSON.stringify(entry) + "\n", { mode: 0o600 });
      } catch (e) {
        log("full_audit_failed", { code: e.code || "UNKNOWN" });
      }
    }
  };

  const prune = () => {
    const t = now();
    for (const [k, s] of sessions) if (s.expiresAt <= t) sessions.delete(k);
  };

  const tokenOf = cookieHeader => {
    const m = String(cookieHeader || "").match(/(?:^|;\s*)nyflow_full=([a-f0-9]{48})(?:;|$)/);
    return m ? m[1] : null;
  };

  const cookieLine = (val, maxAge, secure) =>
    `${COOKIE}=${val}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;

  return {
    on: allowView || users.size > 0,
    allowViewUser: allowView,
    hasUsers: users.size > 0,
    ttlMinutes: ttl,

    /** ตรวจชื่อและรหัสผ่านรายบุคคล ล็อกเฉพาะชื่อที่ใส่ผิดเกินกำหนดเพื่อไม่กระทบคนอื่น */
    login(username, password, { secure = false } = {}) {
      if (!users.size) return { ok: false, status: 404, error: "ยังไม่ได้เปิดโหมดเลขเต็ม" };
      prune();
      const name = typeof username === "string" ? username.trim() : "";
      const pass = typeof password === "string" ? password : "";
      const account = users.get(name);
      if (!account) {
        // เทียบแฮชหลอกเพื่อลดความต่างของเวลาตอบ
        timingSafeEqual(hash(pass), hash("dummy-full-count-password"));
        record(name || "unknown", "login_failed");
        return { ok: false, status: 401, error: "ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง" };
      }
      const t = now();
      account.wrong = account.wrong.filter(ts => t - ts < FAIL_WINDOW);
      if (account.wrong.length >= MAX_FAIL) {
        record(name, "login_locked");
        return { ok: false, status: 429, error: "ใส่รหัสผิดหลายครั้ง รอ 1 นาทีแล้วลองใหม่" };
      }
      if (!timingSafeEqual(hash(pass), account.digest)) {
        account.wrong.push(t);
        record(name, "login_failed");
        return { ok: false, status: 401, error: "ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง" };
      }
      account.wrong = [];
      const sid = randomBytes(24).toString("hex");
      const expiresAt = t + ttlMs;
      sessions.set(sid, { user: name, expiresAt });
      record(name, "login");
      return { ok: true, status: 200, user: name, remainingMs: ttlMs, cookie: cookieLine(sid, Math.round(ttlMs / 1000), secure) };
    },

    /** คืนข้อมูลเซสชันถ้ายังไม่หมดอายุ ไม่เช่นนั้นคืน null */
    sessionOf(cookieHeader) {
      if (!users.size) return null;
      prune();
      const sid = tokenOf(cookieHeader);
      if (!sid) return null;
      const s = sessions.get(sid);
      if (!s) return null;
      const remainingMs = s.expiresAt - now();
      if (remainingMs <= 0) {
        sessions.delete(sid);
        return null;
      }
      return { sid, user: s.user, expiresAt: s.expiresAt, remainingMs };
    },

    /** ตรวจสิทธิ์สำหรับคำขอที่ผ่าน Basic Auth (nyflow) แล้ว: ใช้เซสชันรายคนก่อน หากไม่มีและเปิด allowViewUser ให้ใช้สิทธิ์ nyflow เดิม */
    authorize(cookieHeader) {
      const s = this.sessionOf(cookieHeader);
      if (s) return { ...s, via: "session" };
      if (allowView) return { sid: null, user: "nyflow", expiresAt: null, remainingMs: 0, via: "view_user" };
      return null;
    },

    /** บันทึกการเปิดดูเลขเต็มแต่ละหน้า */
    auditView(session, scope) {
      if (session) record(session.user, "view", scope);
    },

    /** ออกจากโหมดเลขเต็มและลบเซสชันทันที */
    logout(cookieHeader, { secure = false } = {}) {
      prune();
      const sid = tokenOf(cookieHeader);
      const s = sid ? sessions.get(sid) : null;
      if (sid) sessions.delete(sid);
      if (s) record(s.user, "logout");
      return { cookie: cookieLine("", 0, secure) };
    },

    recentAudit: (limit = 50) => recent.slice(-limit),
  };
}
