// หน้ารับทราบ NYFlow: คนกดปุ่มใน LINE แล้วยืนยันตัวที่นี่ เครื่องช่วยส่ง (nyflow-relay) เป็นฝ่ายมาดึงผล
// หน้านี้ติดต่อเข้าโรงพยาบาลไม่ได้ ไม่มีข้อมูลผู้ป่วย ข้อความเดียวที่คนพิมพ์ได้คือชื่อตอนขอลงทะเบียน
import qrcode from "qrcode-generator";
import { PAGE, APP_JS, CSS } from "./page.js";

const VERIFY_URL = "https://api.line.me/oauth2/v2.1/verify";
const LINE_ISSUER = "https://access.line.me";
const KEEP_MS = 30 * 86_400_000;
const ENROLL_MS = 30 * 86_400_000; // เท่ากับ QR ที่ทำจากเครื่องช่วยส่ง
const MAX_WAITING = 50;
const CLOCK_SLACK_MS = 120_000; // นาฬิกาเครื่องช่วยส่งกับที่นี่ต่างกันได้เล็กน้อย
const enc = new TextEncoder();

export const SCOPES = {
  IPD: { unit: "หอผู้ป่วยใน (IPD)", title: "เตียงใกล้เต็ม" },
  INFRA: { unit: "ระบบ IT", title: "อุปกรณ์หรือแหล่งข้อมูลขัดข้อง" },
};
const SEVERITIES = new Set(["INFO", "WATCH", "WARNING", "CRITICAL"]);

class Fail extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
  }
}

const PUBLIC = new Set(["/api/event", "/api/ack", "/api/join", "/api/enroll", "/api/enroll/status", "/api/requests", "/api/decide", "/api/people", "/api/revoke", "/api/approver", "/api/qr"]);

const HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
};
const json = (body, status = 200) => Response.json(body, { status, headers: HEADERS });
const file = (body, type) =>
  new Response(body, {
    headers: {
      ...HEADERS,
      "content-type": `${type}; charset=utf-8`,
      "content-security-policy":
        "default-src 'none'; script-src 'self' https://static.line-scdn.net; style-src 'self'; img-src data:; connect-src 'self' https://*.line.me https://*.line-scdn.net; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    },
  });

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (text) => hex(await crypto.subtle.digest("SHA-256", enc.encode(text)));
const hmacKey = (secret, use) => crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [use]);
function fromB64url(s) {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function settings(env) {
  const liffId = String(env.LIFF_ID || "").trim();
  const channelId = String(env.LINE_LOGIN_CHANNEL_ID || "").trim();
  const secret = String(env.ACK_SECRET || "");
  if (!/^\d+-[A-Za-z0-9_-]+$/.test(liffId) || !/^\d+$/.test(channelId) || secret.length < 32) throw new Fail(503, "not_configured");
  return { liffId, channelId, secret };
}

/** ลิงก์ที่เครื่องช่วยส่งเซ็นไว้ ตรวจก่อนทุกอย่าง คนนอกจึงใช้หน้านี้ยิงไป LINE หรือฐานข้อมูลไม่ได้ */
async function openToken(secret, purpose, token, now) {
  const m = /^([A-Za-z0-9_-]{1,900})\.([A-Za-z0-9_-]{43})$/.exec(typeof token === "string" ? token : "");
  if (!m) throw new Fail(400, "bad_link");
  const good = await crypto.subtle.verify("HMAC", await hmacKey(secret, "verify"), fromB64url(m[2]), enc.encode(`${purpose}.${m[1]}`));
  if (!good) throw new Fail(400, "bad_link");
  const data = JSON.parse(new TextDecoder().decode(fromB64url(m[1])));
  if (!(data.exp > now)) throw new Fail(410, "link_expired");
  return data;
}

async function signToken(secret, purpose, data) {
  const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const body = b64url(enc.encode(JSON.stringify(data)));
  return `${body}.${b64url(new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(secret, "sign"), enc.encode(`${purpose}.${body}`))))}`;
}

async function isRelay(request, secret) {
  const sig = /^Bearer ([0-9a-f]{64})$/.exec(request.headers.get("authorization") || "")?.[1];
  if (!sig) return false;
  const raw = Uint8Array.from(sig.match(/../g), (h) => parseInt(h, 16));
  return crypto.subtle.verify("HMAC", await hmacKey(secret, "verify"), raw, enc.encode("nyflow-ack.relay"));
}

async function whoIs(idToken, channelId, fetcher, now) {
  if (typeof idToken !== "string" || idToken.length > 6000 || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(idToken)) throw new Fail(401, "login_again");
  let res;
  let claims;
  try {
    res = await fetcher(VERIFY_URL, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
      body: new URLSearchParams({ id_token: idToken, client_id: channelId }),
    });
    claims = await res.json();
  } catch {
    throw new Fail(503, "line_unavailable");
  }
  if (res.status === 400 || res.status === 401) throw new Fail(401, "login_again");
  if (!res.ok) throw new Fail(503, "line_unavailable");
  if (claims?.iss !== LINE_ISSUER || claims.aud !== channelId || !/^U[0-9a-f]{32}$/.test(claims.sub) || !(claims.exp * 1000 > now)) throw new Fail(401, "login_again");
  return sha256(`${channelId}:${claims.sub}`);
}

async function readJson(request) {
  const text = await request.text();
  if (text.length > 65_536) throw new Fail(413, "too_large");
  try {
    const body = JSON.parse(text);
    if (body && typeof body === "object" && !Array.isArray(body)) return body;
  } catch {
    // ตอบแบบเดียวกันด้านล่าง
  }
  throw new Fail(400, "bad_request");
}

const personOf = (db, subject) => db.prepare("SELECT id, name, scopes, approver FROM people WHERE subject_hash = ? AND revoked_at IS NULL").bind(subject).first();

const unitsOf = (scopes) => scopes.split(",").map((s) => SCOPES[s].unit);

function cleanName(raw) {
  const name = String(typeof raw === "string" ? raw : "").normalize("NFC").replace(/\s+/g, " ").replace(/\p{C}/gu, "").trim();
  if (name.length < 2 || name.length > 60 || /[<>]|\d{5}/.test(name)) throw new Fail(400, "bad_name");
  return name;
}

/** เลขที่ผู้ขออ่านจากจอตัวเองให้ผู้อนุมัติฟัง กันคนอื่นพิมพ์ชื่อแทน */
const codeOf = (id) => String(parseInt(id.slice(0, 8), 16) % 10_000).padStart(4, "0");

async function enrollView(db, scope, subject, person) {
  const view = { unit: SCOPES[scope].unit };
  if (person?.scopes.split(",").includes(scope)) return { ...view, state: "registered", name: person.name };
  if (person) view.me = person.name; // มีหน่วยอื่นอยู่แล้ว กำลังขอเพิ่มหน่วย ใช้ชื่อเดิม
  const req = await db.prepare("SELECT id, name, scope, result FROM requests WHERE subject_hash = ?").bind(subject).first();
  if (req?.scope !== scope) return { ...view, state: "new", other: req?.result === "waiting" ? SCOPES[req.scope].unit : undefined };
  return { ...view, state: req.result, name: req.name, code: codeOf(req.id) };
}

async function enroll(db, scope, subject, rawName, now) {
  const person = await personOf(db, subject);
  if (!person?.scopes.split(",").includes(scope)) {
    const name = person ? person.name : cleanName(rawName);
    await db.prepare("DELETE FROM requests WHERE requested_at < ?").bind(now - KEEP_MS).run();
    const res = await db
      .prepare(
        `INSERT INTO requests (id, subject_hash, name, scope, requested_at)
         SELECT ?1, ?2, ?3, ?4, ?5 WHERE (SELECT COUNT(*) FROM requests WHERE result = 'waiting' AND subject_hash <> ?2) < ${MAX_WAITING}
         ON CONFLICT (subject_hash) DO UPDATE SET id = ?1, name = ?3, scope = ?4, requested_at = ?5, result = 'waiting'`,
      )
      .bind(crypto.randomUUID(), subject, name, scope, now)
      .run();
    if (!res.meta.changes) throw new Fail(429, "too_many_requests");
  }
  return enrollView(db, scope, subject, person);
}

async function decide(db, approver, id, ok, now) {
  if (typeof id !== "string" || typeof ok !== "boolean") throw new Fail(400, "bad_request");
  const mine = "FROM requests WHERE id = ?1 AND result = 'waiting'";
  if (!ok) return void (await db.prepare("UPDATE requests SET result = 'refused' WHERE id = ? AND result = 'waiting'").bind(id).run());
  // ทำพร้อมกันทั้งชุด: มีหน่วยอื่นอยู่แล้ว = เพิ่มหน่วย ไม่มี = ลงทะเบียนใหม่ อนุมัติซ้ำไม่มีผล
  await db.batch([
    db
      .prepare(
        `UPDATE people SET scopes = scopes || ',' || (SELECT scope ${mine}), approved_by = ?2
         WHERE revoked_at IS NULL AND subject_hash = (SELECT subject_hash ${mine}) AND instr(',' || scopes || ',', ',' || (SELECT scope ${mine}) || ',') = 0`,
      )
      .bind(id, approver.id),
    db
      .prepare(
        `INSERT INTO people (id, subject_hash, name, scopes, created_at, approved_by) SELECT id, subject_hash, name, scope, ?3, ?2 ${mine}
         AND NOT EXISTS (SELECT 1 FROM people p WHERE p.subject_hash = requests.subject_hash AND p.revoked_at IS NULL)`,
      )
      .bind(id, approver.id, now),
    db.prepare(`DELETE ${mine}`).bind(id),
  ]);
}

async function waitingList(db) {
  const rows = await db
    .prepare(
      "SELECT r.id, r.name, r.scope, r.requested_at, p.scopes AS has FROM requests r LEFT JOIN people p ON p.subject_hash = r.subject_hash AND p.revoked_at IS NULL WHERE r.result = 'waiting' ORDER BY r.requested_at",
    )
    .all();
  return { requests: rows.results.map((r) => ({ id: r.id, name: r.name, unit: SCOPES[r.scope].unit, at: r.requested_at, code: codeOf(r.id), has: r.has ? unitsOf(r.has) : [] })) };
}

async function peopleList(db, me) {
  const rows = await db
    .prepare("SELECT p.id, p.name, p.scopes, p.approver, p.created_at, a.name AS approved_by FROM people p LEFT JOIN people a ON a.id = p.approved_by WHERE p.revoked_at IS NULL ORDER BY p.name, p.created_at")
    .all();
  return { people: rows.results.map((p) => ({ id: p.id, name: p.name, units: unitsOf(p.scopes), approver: p.approver === 1, at: p.created_at, by: p.approved_by, me: p.id === me.id })) };
}

/** แก้สิทธิ์ตัวเองไม่ได้ และต้องยังเป็นผู้อนุมัติอยู่ตอนบันทึก จึงเหลือผู้อนุมัติอย่างน้อยหนึ่งคนเสมอ แม้สองคนถอนกันเองพร้อมกัน */
const BY_APPROVER = "id = ?1 AND id <> ?2 AND revoked_at IS NULL AND EXISTS (SELECT 1 FROM people me WHERE me.id = ?2 AND me.approver = 1 AND me.revoked_at IS NULL)";
async function changePerson(db, me, path, body, now) {
  if (typeof body.id !== "string" || (path === "/api/approver" && typeof body.on !== "boolean")) throw new Fail(400, "bad_request");
  const stmt =
    path === "/api/revoke"
      ? db.prepare(`UPDATE people SET revoked_at = ?3, changed_by = ?2 WHERE ${BY_APPROVER}`).bind(body.id, me.id, now)
      : db.prepare(`UPDATE people SET approver = ?3, changed_by = ?2 WHERE ${BY_APPROVER}`).bind(body.id, me.id, body.on ? 1 : 0);
  if (!(await stmt.run()).meta.changes) throw new Fail(409, "changed");
}

async function unitQr(cfg, scope, now) {
  if (typeof scope !== "string" || !Object.hasOwn(SCOPES, scope)) throw new Fail(400, "bad_request");
  const exp = now + ENROLL_MS;
  const link = `https://liff.line.me/${cfg.liffId}?enroll=${await signToken(cfg.secret, "enroll", { s: scope, exp })}`;
  const qr = qrcode(0, "M");
  qr.addData(link);
  qr.make();
  return { unit: SCOPES[scope].unit, exp, link, image: qr.createDataURL(8, 32) };
}

/** สถานะของเหตุการณ์สำหรับคนนี้ เห็นชื่อผู้กดเฉพาะคนที่มีสิทธิ์ในหน่วยเดียวกัน */
async function eventView(db, event, person) {
  const scope = SCOPES[event.s];
  const allowed = Boolean(person && person.scopes.split(",").includes(event.s));
  const view = {
    title: scope.title,
    unit: scope.unit,
    ...(SEVERITIES.has(event.v) ? { severity: event.v } : {}),
    sent_at: event.iat,
    registered: Boolean(person),
    allowed,
  };
  if (!person) return view;
  view.me = person.name;
  if (!allowed) return view;
  const rows = (
    await db
      .prepare("SELECT a.person_id, a.pressed_at, a.result, p.name FROM acks a JOIN people p ON p.id = a.person_id WHERE a.incident_id = ? ORDER BY a.pressed_at")
      .bind(event.i)
      .all()
  ).results;
  // การกดนับเฉพาะข้อความที่ส่งก่อนกด ข้อความเตือนรอบใหม่กดได้อีก
  const mine = rows.find((r) => r.person_id === person.id && r.pressed_at + CLOCK_SLACK_MS >= event.iat);
  const first = rows.find((r) => r.result === "ok");
  if (mine) view.mine = { at: mine.pressed_at, result: mine.result };
  if (first) view.first = { name: first.name, at: first.pressed_at };
  return view;
}

async function publicApi(path, request, env, cfg, fetcher, now) {
  const origin = request.headers.get("origin");
  if (origin && origin !== new URL(request.url).origin) throw new Fail(403, "forbidden");
  const body = await readJson(request);
  const db = env.DB;

  if (path === "/api/join") {
    const invite = await openToken(cfg.secret, "invite", body.token, now);
    const subject = await whoIs(body.idToken, cfg.channelId, fetcher, now);
    const used = await db.prepare("SELECT subject_hash, revoked_at FROM people WHERE id = ?").bind(invite.id).first();
    if (used && (used.subject_hash !== subject || used.revoked_at)) throw new Fail(409, "invite_used");
    if (!used) {
      try {
        // คำเชิญใหม่แทนอันเดิมของคนเดียวกัน เช่น ย้ายหน่วย
        await db.batch([
          db.prepare("UPDATE people SET revoked_at = ? WHERE subject_hash = ? AND revoked_at IS NULL").bind(now, subject),
          db.prepare("INSERT INTO people (id, subject_hash, name, scopes, created_at) VALUES (?, ?, ?, ?, ?)").bind(invite.id, subject, invite.n, invite.s, now),
          db.prepare("DELETE FROM requests WHERE subject_hash = ?").bind(subject),
        ]);
      } catch {
        throw new Fail(409, "invite_used"); // สองคนเปิดคำเชิญเดียวกันพร้อมกัน
      }
    }
    return json({ name: invite.n, units: unitsOf(invite.s) });
  }

  if (path === "/api/enroll" || path === "/api/enroll/status") {
    const unit = await openToken(cfg.secret, "enroll", body.token, now);
    const subject = await whoIs(body.idToken, cfg.channelId, fetcher, now);
    return json(path === "/api/enroll" ? await enroll(db, unit.s, subject, body.name, now) : await enrollView(db, unit.s, subject, await personOf(db, subject)));
  }

  if (["/api/requests", "/api/decide", "/api/people", "/api/revoke", "/api/approver", "/api/qr"].includes(path)) {
    await openToken(cfg.secret, "approve", body.token, now);
    const approver = await personOf(db, await whoIs(body.idToken, cfg.channelId, fetcher, now));
    if (!approver?.approver) throw new Fail(403, "not_approver"); // ลิงก์อย่างเดียวไม่ให้สิทธิ์
    if (path === "/api/qr") return json(await unitQr(cfg, body.scope, now));
    if (path === "/api/decide") await decide(db, approver, body.id, body.ok, now);
    if (path === "/api/decide" || path === "/api/requests") return json(await waitingList(db));
    if (path !== "/api/people") await changePerson(db, approver, path, body, now);
    return json(await peopleList(db, approver));
  }

  const event = await openToken(cfg.secret, "ack", body.token, now);
  const person = await personOf(db, await whoIs(body.idToken, cfg.channelId, fetcher, now));
  if (path === "/api/ack") {
    if (!person) throw new Fail(403, "not_registered");
    if (!person.scopes.split(",").includes(event.s)) throw new Fail(403, "not_your_unit");
    await db
      .prepare(
        `INSERT INTO acks (incident_id, person_id, scope, pressed_at) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT (incident_id, person_id) DO UPDATE SET pressed_at = ?4, result = 'waiting', done_at = NULL
         WHERE acks.pressed_at + ${CLOCK_SLACK_MS} < ?5`,
      )
      .bind(event.i, person.id, event.s, now, event.iat)
      .run();
  }
  return json(await eventView(db, event, person));
}

async function relayApi(path, request, env, now) {
  const db = env.DB;
  if (path === "/relay/acks" && request.method === "GET") {
    const rows = await db
      .prepare(
        "SELECT a.incident_id, a.person_id, a.scope, a.pressed_at, p.name FROM acks a JOIN people p ON p.id = a.person_id WHERE a.result = 'waiting' AND p.revoked_at IS NULL ORDER BY a.pressed_at LIMIT 50",
      )
      .all();
    return json({ acks: rows.results });
  }
  if (path === "/relay/people" && request.method === "GET") {
    return json({ people: (await db.prepare("SELECT id, name, scopes, created_at, approver, approved_by FROM people WHERE revoked_at IS NULL ORDER BY created_at").all()).results });
  }
  if (request.method !== "POST") throw new Fail(405, "method_not_allowed");
  const body = await readJson(request);
  if (path === "/relay/done") {
    const rows = Array.isArray(body.results) ? body.results.slice(0, 50) : [];
    if (!rows.every((r) => typeof r?.incident_id === "string" && typeof r.person_id === "string" && Number.isSafeInteger(r.pressed_at) && ["ok", "closed", "refused"].includes(r.result))) throw new Fail(400, "bad_request");
    await db.batch([
      ...rows.map((r) => db.prepare("UPDATE acks SET result = ?, done_at = ? WHERE incident_id = ? AND person_id = ? AND pressed_at = ? AND result = 'waiting'").bind(r.result, now, r.incident_id, r.person_id, r.pressed_at)),
      db.prepare("DELETE FROM acks WHERE pressed_at < ?").bind(now - KEEP_MS),
    ]);
    return json({ ok: true });
  }
  if (path === "/relay/revoke") {
    const res = await db.prepare("UPDATE people SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").bind(now, String(body.id || "")).run();
    return json({ revoked: res.meta.changes });
  }
  if (path === "/relay/approver") {
    const res = await db.prepare("UPDATE people SET approver = ?, changed_by = NULL WHERE id = ? AND revoked_at IS NULL").bind(body.on === true ? 1 : 0, String(body.id || "")).run();
    return json({ changed: res.meta.changes });
  }
  throw new Fail(404, "not_found");
}

export async function handle(request, env, { fetcher = fetch, now = Date.now() } = {}) {
  try {
    const path = new URL(request.url).pathname;
    if (request.method === "GET") {
      if (path === "/") return file(PAGE, "text/html");
      if (path === "/app.js") return file(APP_JS, "text/javascript");
      if (path === "/app.css") return file(CSS, "text/css");
      if (path === "/config") return json({ liffId: settings(env).liffId });
    }
    if (path.startsWith("/relay/")) {
      if (!(await isRelay(request, settings(env).secret))) throw new Fail(401, "unauthorized");
      return await relayApi(path, request, env, now);
    }
    if (request.method === "POST" && PUBLIC.has(path)) return await publicApi(path, request, env, settings(env), fetcher, now);
    throw new Fail(404, "not_found");
  } catch (err) {
    if (err instanceof Fail) return json({ error: err.message }, err.status);
    console.error("ack_internal_error", err instanceof Error ? err.name : "Error"); // ไม่บันทึกเนื้อหา
    return json({ error: "internal_error" }, 500);
  }
}

export default { fetch: (request, env) => handle(request, env) };
