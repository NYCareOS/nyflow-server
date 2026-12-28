#!/usr/bin/env node
// NYFlow Notify Relay: เครื่องช่วยส่ง
// รับข้อความแจ้งเตือนจาก NYFlow Notify ทาง LAN แล้วส่งต่อไป MOPH Notify ทางอินเทอร์เน็ต
// เครื่อง NYFlow ไม่ต้องออกเน็ต เครื่องนี้ไม่ต้องเข้าฐาน HIS
// ไฟล์เดียว ใช้ Node 20+ ไม่ต้องติดตั้งแพ็กเกจเพิ่ม

import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const VERSION = "0.4.0";
const DEFAULT_MOPH_URL = "https://morpromt2f.moph.go.th/api/notify/send";
const MAX_BODY_BYTES = 16 * 1024;
const MAX_TEXT_CHARS = 1900;
// ต้องนานกว่าช่วงที่ NYFlow อาจกู้ข้อมูลสำรองแล้วส่งรายการเดิมมาอีก
const STATE_TTL_MS = 90 * 24 * 3600 * 1000;
// ผิดพลาดก่อนต่อปลายทางได้ = ยังไม่ได้ส่งแน่นอน ลองใหม่ได้
const NOT_SENT_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);

// ด่านกันข้อมูลผู้ป่วยชั้นที่สอง (ชั้นแรกอยู่ใน nyflow-notify/src/privacy.ts)
const FORBIDDEN_TEXT_PATTERNS = [
  { label: "HN", re: /\bHN\s*[:=#]?\s*\d{4,10}\b/i },
  { label: "VN", re: /\bVN\s*[:=#]?\s*[A-Z0-9]{6,16}\b/i },
  { label: "THAI_CID", re: /\b\d{1}-\d{4}-\d{5}-\d{2}-\d{1}\b|\b\d{13}\b/ },
  { label: "CARD_UID", re: /\b(?:card_uid|nfc_uid|uid)\s*[:=#]\s*[0-9a-fA-F:-]{6,}\b/i },
  { label: "SECRET_TOKEN", re: /\b(?:Bearer\s+[A-Za-z0-9._-]{12,}|sk_[A-Za-z0-9]{12,})\b/ },
];

export function findForbiddenPattern(text) {
  for (const rule of FORBIDDEN_TEXT_PATTERNS) if (rule.re.test(text)) return rule.label;
  return null;
}

const FLEX_BUBBLE_KEYS = new Set(["type", "header", "body", "footer"]);
const FLEX_BOX_KEYS = new Set(["type", "layout", "backgroundColor", "spacing", "margin", "paddingAll", "contents"]);
const FLEX_TEXT_KEYS = new Set(["type", "text", "color", "size", "weight", "wrap", "align", "flex", "margin"]);
const FLEX_SEP_KEYS = new Set(["type", "margin", "color"]);
const FLEX_BTN_KEYS = new Set(["type", "style", "color", "height", "action"]);
const ACK_BUTTON_COLOR = "#047857";

/** ตรวจโครงสร้างการ์ด LINE Flex เฉพาะชุดฟิลด์ที่ MOPH รองรับ และกันข้อมูลผู้ป่วยชั้นที่สอง */
export function validateFlexCard(card) {
  if (!card || typeof card !== "object" || Array.isArray(card)) return { ok: false, error: "bad_flex_card" };
  if (card.type !== "flex" || typeof card.altText !== "string" || !card.altText.trim() || card.altText.length > 400) {
    return { ok: false, error: "bad_flex_card" };
  }
  const altHit = findForbiddenPattern(card.altText);
  if (altHit) return { ok: false, error: `forbidden_pattern:${altHit}` };
  const bubble = card.contents;
  if (!bubble || typeof bubble !== "object" || Array.isArray(bubble) || bubble.type !== "bubble" || !bubble.body) {
    return { ok: false, error: "bad_flex_card" };
  }
  for (const k of Object.keys(bubble)) if (!FLEX_BUBBLE_KEYS.has(k)) return { ok: false, error: "bad_flex_card" };
  let nodes = 0;
  const walk = (node, depth) => {
    if (++nodes > 60 || depth > 8 || !node || typeof node !== "object" || Array.isArray(node)) return "bad_flex_card";
    if (node.type === "box") {
      if (!["vertical", "horizontal"].includes(node.layout) || !Array.isArray(node.contents)) return "bad_flex_card";
      for (const k of Object.keys(node)) if (!FLEX_BOX_KEYS.has(k)) return "bad_flex_card";
      for (const child of node.contents) {
        const err = walk(child, depth + 1);
        if (err) return err;
      }
      return null;
    }
    if (node.type === "text") {
      if (typeof node.text !== "string" || !node.text) return "bad_flex_card";
      for (const k of Object.keys(node)) if (!FLEX_TEXT_KEYS.has(k)) return "bad_flex_card";
      const hit = findForbiddenPattern(node.text);
      return hit ? `forbidden_pattern:${hit}` : null;
    }
    if (node.type === "separator") {
      for (const k of Object.keys(node)) if (!FLEX_SEP_KEYS.has(k)) return "bad_flex_card";
      return null;
    }
    if (node.type === "button") {
      for (const k of Object.keys(node)) if (!FLEX_BTN_KEYS.has(k)) return "bad_flex_card";
      const a = node.action;
      if (!a || typeof a !== "object" || a.type !== "uri" || typeof a.label !== "string" || !a.label || typeof a.uri !== "string" || !a.uri.startsWith("https://")) {
        return "bad_flex_card";
      }
      const hit = findForbiddenPattern(a.label);
      return hit ? `forbidden_pattern:${hit}` : null;
    }
    return "bad_flex_card";
  };
  for (const part of [bubble.header, bubble.body, bubble.footer]) {
    if (part !== undefined) {
      const err = walk(part, 1);
      if (err) return { ok: false, error: err };
    }
  }
  return { ok: true };
}

/** การ์ดเตือนเมื่อ NYFlow Notify เงียบเกินกำหนด (ใช้ร่วมกับข้อความล้วนเป็น fallback) */
export function watchSilentCard(since) {
  return {
    type: "flex",
    altText: `▲ วิกฤต · ระบบ IT · NYFlow หยุดทำงาน (ไม่มีสัญญาณตั้งแต่ ${since} น.)`,
    contents: {
      type: "bubble",
      header: {
        type: "box",
        layout: "vertical",
        backgroundColor: "#991B1B",
        contents: [
          { type: "text", text: "▲ วิกฤต · ระบบเตือน NYFlow หยุดทำงาน", color: "#FFFFFF", size: "sm", weight: "bold", wrap: true },
          { type: "text", text: "ระบบ IT · ตรวจจับจากเครื่องช่วยส่ง", color: "#FEE2E2", size: "xs", wrap: true },
        ],
      },
      body: {
        type: "box",
        layout: "vertical",
        spacing: "sm",
        contents: [
          { type: "text", text: `ไม่มีสัญญาณตั้งแต่ ${since} น.`, size: "md", weight: "bold", color: "#0F172A", wrap: true },
          { type: "text", text: "ระหว่างนี้ระบบจะไม่ส่งเตือนเตียงและสรุปเช้าอัตโนมัติ", size: "sm", color: "#334155", wrap: true },
        ],
      },
    },
  };
}

/** อ่านไฟล์ KEY=VALUE แบบง่าย ค่าที่ตั้งใน environment อยู่แล้วจะไม่ถูกทับ */
export function loadEnvFile(file, env = process.env) {
  if (!fs.existsSync(file)) return false;
  for (const raw of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    if (env[key] === undefined) env[key] = val;
  }
  return true;
}

/** destination_ref ของ route เช่น "sandbox:hospital-brief" -> "SANDBOX_HOSPITAL_BRIEF" */
export function refToEnvSuffix(ref) {
  return ref.toUpperCase().replace(/[^A-Z0-9]/g, "_");
}

function isLocalHost(h) {
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
}

export function readConfig(env = process.env) {
  const token = env.RELAY_TOKEN || "";
  if (token.length < 24) throw new Error("RELAY_TOKEN ต้องยาวอย่างน้อย 24 ตัวอักษร");
  const mophUrl = new URL(env.MOPH_NOTIFY_URL || DEFAULT_MOPH_URL);
  const allowLocalMoph = env.RELAY_ALLOW_LOCAL_MOPH === "true";
  const mophOk =
    (mophUrl.protocol === "https:" && (mophUrl.hostname === "moph.go.th" || mophUrl.hostname.endsWith(".moph.go.th"))) ||
    (allowLocalMoph && mophUrl.protocol === "http:" && isLocalHost(mophUrl.hostname));
  if (!mophOk) throw new Error("MOPH_NOTIFY_URL ต้องเป็น https://*.moph.go.th เท่านั้น");
  // กุญแจของกลุ่มทดลองกับกลุ่มจริงต้องเป็นคนละชุด ไม่งั้นข้อความทดลองจะไปถึงกลุ่มจริง
  const owners = { true: new Set(), false: new Set() };
  for (const [k, v] of Object.entries(env)) {
    const m = /^MOPH_(?:CLIENT|SECRET)_KEY_([A-Z0-9_]+)$/.exec(k);
    if (m && v) owners[m[1].startsWith("SANDBOX_")].add(v);
  }
  if ([...owners.true].some((v) => owners.false.has(v))) throw new Error("กุญแจ MOPH ของกลุ่มทดลอง (SANDBOX_) ซ้ำกับกลุ่มจริง ต้องใช้คนละชุด");
  const watchRef = (env.RELAY_WATCH_REF || "").trim();
  const watchMin = Number(env.RELAY_WATCH_SILENT_MIN || 10);
  if (!(watchMin >= 3 && watchMin <= 1440)) throw new Error("RELAY_WATCH_SILENT_MIN ต้องเป็นตัวเลข 3-1440 (นาที)");
  // เปิดเฝ้าไว้แต่ส่งไม่ได้ = คนเข้าใจว่ามีคนเฝ้าทั้งที่ไม่มี จึงไม่ยอมเปิดโปรแกรม
  const dryRun = env.RELAY_DRY_RUN !== "false";
  if (watchRef && !dryRun && !keysFor({ env }, watchRef)) throw new Error("RELAY_WATCH_REF ยังไม่มีกุญแจ MOPH ของกลุ่มนั้น");
  const allowFrom = (env.RELAY_ALLOW_FROM || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    token,
    host: env.RELAY_HOST || "0.0.0.0",
    port: Number(env.RELAY_PORT || 8096),
    dryRun,
    mophUrl: mophUrl.toString(),
    mophTimeoutMs: Number(env.MOPH_TIMEOUT_MS || 6000),
    allowFrom,
    maxPerMinute: Number(env.RELAY_MAX_PER_MIN || 30),
    stateFile: env.RELAY_STATE_FILE || "",
    // เฝ้า Notify: เงียบเกินกี่นาทีจึงแจ้งกลุ่มไหน ไม่ตั้งค่า = ไม่เฝ้า
    watchRef,
    watchSilentMs: watchMin * 60_000,
    ack: readAck(env, allowLocalMoph),
    env,
  };
}

function keysFor(config, ref) {
  const suffix = refToEnvSuffix(ref);
  const clientKey = config.env[`MOPH_CLIENT_KEY_${suffix}`];
  const secretKey = config.env[`MOPH_SECRET_KEY_${suffix}`];
  return clientKey && secretKey ? { clientKey, secretKey } : null;
}

const ACK_SCOPES = ["IPD", "INFRA"];
const ACK_EVENTS = new Set(["OPENED", "REMINDER", "ESCALATED"]);
const ACK_SEVERITIES = new Set(["INFO", "WATCH", "WARNING", "CRITICAL"]);
const ACK_LINK_MS = 24 * 3_600_000;
const INVITE_MS = 7 * 86_400_000;
const ENROLL_MS = 30 * 86_400_000;
const APPROVE_MS = 365 * 86_400_000;

/** ปุ่มรับทราบใน LINE: ต้องตั้งครบทั้งสามค่า ไม่ตั้งเลย = ไม่มีปุ่ม */
function readAck(env, allowLocal) {
  const [url, liffId, secret] = ["ACK_URL", "ACK_LIFF_ID", "ACK_SECRET"].map((k) => (env[k] || "").trim());
  if (!url && !liffId && !secret) return null;
  if (!URL.canParse(url) || !/^\d+-[A-Za-z0-9_-]+$/.test(liffId) || secret.length < 32) throw new Error("ACK_URL, ACK_LIFF_ID และ ACK_SECRET (ยาวอย่างน้อย 32 ตัว) ต้องตั้งให้ครบ");
  const u = new URL(url);
  if (u.protocol !== "https:" && !(allowLocal && u.protocol === "http:" && isLocalHost(u.hostname))) throw new Error("ACK_URL ต้องเป็น https");
  return { origin: u.origin, liffId, secret };
}

function signedToken(secret, purpose, data) {
  const body = Buffer.from(JSON.stringify(data)).toString("base64url");
  return `${body}.${crypto.createHmac("sha256", secret).update(`${purpose}.${body}`).digest("base64url")}`;
}
const liffLink = (ack, name, token) => `https://liff.line.me/${ack.liffId}?${name}=${token}`;

/** ลิงก์ลงทะเบียนใช้ได้คนเดียว ครั้งเดียว ภายใน 7 วัน ชื่อและหน่วยเซ็นกำกับไว้ แก้เองไม่ได้ */
export function inviteLink(ack, name, scopes, now = Date.now()) {
  const n = String(name || "").trim();
  if (!n || n.length > 60 || /[<>\n]|\d{5}/.test(n)) throw new Error("ชื่อต้องยาว 1-60 ตัว และไม่มีเลขยาว");
  const s = [...new Set(scopes)];
  if (!s.length || s.some((x) => !ACK_SCOPES.includes(x))) throw new Error(`หน่วยต้องเป็น ${ACK_SCOPES.join(" หรือ ")}`);
  return liffLink(ack, "join", signedToken(ack.secret, "invite", { id: crypto.randomUUID(), n, s: s.join(","), exp: now + INVITE_MS }));
}

/** ลิงก์สำหรับทำ QR ของหน่วย ใช้ได้หลายคนใน 30 วัน แต่ละคนต้องได้รับอนุมัติก่อนจึงกดรับทราบได้ */
export function enrollLink(ack, scope, now = Date.now()) {
  if (!ACK_SCOPES.includes(scope)) throw new Error(`หน่วยต้องเป็น ${ACK_SCOPES.join(" หรือ ")}`);
  return liffLink(ack, "enroll", signedToken(ack.secret, "enroll", { s: scope, exp: now + ENROLL_MS }));
}

/** ลิงก์หน้าอนุมัติ ลิงก์ไม่ให้สิทธิ์เอง ต้องเป็นคนที่ตั้งเป็นผู้อนุมัติแล้ว */
export const approveLink = (ack, now = Date.now()) => liffLink(ack, "approve", signedToken(ack.secret, "approve", { exp: now + APPROVE_MS }));

/** การ์ด LINE ที่มีปุ่มรับทราบ หรือ null เมื่อเรื่องนี้ไม่ต้องมีคนรับทราบ */
export function ackCard(ack, body, text, now = Date.now()) {
  if (!ack || !ACK_SCOPES.includes(body.ack_scope) || !ACK_EVENTS.has(body.event_type) || !/^[0-9a-f-]{36}$/i.test(body.incident_id || "")) return null;
  const tokenData = {
    i: body.incident_id,
    s: body.ack_scope,
    ...(ACK_SEVERITIES.has(body.severity) ? { v: body.severity } : {}),
    iat: now,
    exp: now + ACK_LINK_MS,
  };
  const uri = liffLink(ack, "t", signedToken(ack.secret, "ack", tokenData));
  const footer = {
    type: "box",
    layout: "vertical",
    contents: [{ type: "button", style: "primary", color: ACK_BUTTON_COLOR, height: "sm", action: { type: "uri", label: "รับทราบ", uri } }],
  };
  if (body.flex && validateFlexCard(body.flex).ok) {
    return {
      ...body.flex,
      contents: { ...body.flex.contents, footer },
    };
  }
  return {
    type: "flex",
    altText: text.slice(0, 400),
    contents: {
      type: "bubble",
      body: { type: "box", layout: "vertical", contents: [{ type: "text", text, wrap: true }] },
      footer,
    },
  };
}

/** เครื่องนี้เป็นฝ่ายออกไปหาหน้ารับทราบเสมอ หน้านั้นติดต่อเข้ามาไม่ได้ */
export async function callAckSite(config, method, pathname, body, fetchImpl = globalThis.fetch) {
  const { origin, secret } = config.ack;
  const res = await fetchImpl(`${origin}${pathname}`, {
    method,
    redirect: "manual",
    headers: { authorization: `Bearer ${crypto.createHmac("sha256", secret).update("nyflow-ack.relay").digest("hex")}`, "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(config.mophTimeoutMs),
  });
  if (!res.ok) throw Object.assign(new Error("ack_site_refused"), { detail: `ack_site_${res.status}` });
  return res.json();
}

export function configuredRefs(config) {
  const out = [];
  for (const k of Object.keys(config.env)) {
    const m = /^MOPH_CLIENT_KEY_([A-Z0-9_]+)$/.exec(k);
    if (m && config.env[k] && config.env[`MOPH_SECRET_KEY_${m[1]}`]) out.push(m[1]);
  }
  return out.sort();
}

function tokenMatches(expected, header) {
  const m = /^Bearer\s+(.+)$/.exec(header || "");
  if (!m) return false;
  const a = crypto.createHash("sha256").update(m[1]).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

function clientIp(req) {
  return (req.socket.remoteAddress || "").replace(/^::ffff:/, "");
}

/**
 * จำ idempotency key กันส่งซ้ำเมื่อ NYFlow Notify ลองใหม่
 * บันทึก pending ลงดิสก์ก่อนส่งเสมอ ถ้าเครื่องดับกลางทาง รายการนั้นจะกลายเป็น unknown ไม่ถูกส่งซ้ำ
 */
class SentLog {
  constructor(file) {
    this.file = file;
    this.map = new Map();
    if (file && fs.existsSync(file)) {
      let saved;
      try {
        saved = JSON.parse(fs.readFileSync(file, "utf8"));
        if (!saved || typeof saved !== "object" || Array.isArray(saved)) throw new Error("shape");
      } catch {
        // เริ่มใหม่เองจะลืมว่าเคยส่งอะไรไปแล้ว จึงต้องให้คนตัดสินใจ
        throw new Error(`ไฟล์สถานะเสีย: ${file} เก็บสำเนาไว้ ตรวจรายการที่ค้างใน NYFlow Notify แล้วจึงย้ายไฟล์ออกและเปิดใหม่`);
      }
      for (const [k, v] of Object.entries(saved)) this.map.set(k, v.status === "pending" ? { ...v, status: "unknown" } : v);
    }
    this.prune();
  }
  prune(now = Date.now()) {
    for (const [k, v] of this.map) if (now - v.at > STATE_TTL_MS) this.map.delete(k);
  }
  get(k) {
    return this.map.get(k);
  }
  set(k, v) {
    this.map.set(k, { ...v, at: Date.now() });
    this.save();
  }
  delete(k) {
    this.map.delete(k);
    this.save();
  }
  save() {
    if (!this.file) return;
    this.prune();
    const tmp = `${this.file}.tmp`;
    const fd = fs.openSync(tmp, "w", 0o600);
    try {
      fs.writeSync(fd, JSON.stringify(Object.fromEntries(this.map)));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.file);
  }
}

function log(event, fields = {}) {
  // ห้ามบันทึกข้อความหรือกุญแจ บันทึกแค่ข้อมูลประกอบ
  process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), event, ...fields })}\n`);
}

function reply(res, status, body, headers = {}) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...headers });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("too_large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/**
 * ผลจริงอยู่ในตัวคำตอบ: MOPH ตอบ HTTP 200 แม้รหัสผิด เช่น {"status":401,"message":"Unauthorized"}
 * คู่มือเรียกช่องนี้ว่า message_code ของจริงใช้ status จึงอ่านทั้งสองช่อง ถ้าขัดกันให้ถือตามช่องที่ไม่ใช่ 200
 */
function bodyCode(data) {
  if (!data || typeof data !== "object") return null;
  const given = [data.message_code, data.status].filter((v) => v !== undefined && v !== null && v !== "");
  const codes = given.map((v) => (/^[1-5]\d\d$/.test(String(v)) ? Number(v) : null));
  if (!codes.length || codes.includes(null)) return null;
  return codes.find((c) => c !== 200) ?? 200;
}

/** ชื่อช่องในคำตอบเท่านั้น ไม่เก็บค่า */
function bodyShape(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return "not_object";
  return Object.keys(data).slice(0, 8).map((k) => (/^[A-Za-z_]{1,24}$/.test(k) ? k : "?")).join(",");
}

/** ส่งหนึ่งข้อความไป MOPH Notify ตามแบบ namyuen-rm-worker src/server/moph.js */
export async function sendToMoph(config, keys, message, fetchImpl = globalThis.fetch) {
  let res;
  try {
    res = await fetchImpl(config.mophUrl, {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/json",
        "client-key": keys.clientKey,
        "secret-key": keys.secretKey,
      },
      body: JSON.stringify({ messages: [typeof message === "string" ? { type: "text", text: message } : message] }),
      signal: AbortSignal.timeout(config.mophTimeoutMs),
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : "Error";
    if (NOT_SENT_CODES.has(err?.cause?.code)) return { kind: "retryable", detail: "moph_unreachable" };
    return { kind: "unknown", detail: name === "TimeoutError" || name === "AbortError" ? "moph_timeout" : "moph_connection_lost" };
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    // บางครั้งไม่มี JSON
  }
  const code = res.ok ? bodyCode(data) : res.status;
  if (res.ok && code === 200) return { kind: "ok", httpStatus: res.status };
  // ตอบ 2xx แต่อ่านผลไม่ได้: อาจส่งแล้วหรือยังก็ได้ เก็บชื่อช่องไว้ดูว่า MOPH เปลี่ยนรูปแบบหรือไม่
  if (code === null) return { kind: "unknown", detail: "moph_unverified_response", shape: bodyShape(data) };
  const detail = `${res.ok ? "moph_status" : "moph_http"}_${code}`;
  if (code === 429) return { kind: "rate_limited", retryAfter: res.headers.get("retry-after") || "60" };
  if (code === 503) return { kind: "retryable", detail };
  if (code >= 500 || code === 408) return { kind: "unknown", detail };
  return { kind: "rejected", detail };
}

const hhmm = (ms) => new Date(ms + 7 * 36e5).toISOString().slice(11, 16);

/**
 * สัญญาณชีพของ Notify: เงียบเกินกำหนด = เครื่องนี้แจ้งเองโดยไม่ต้องพึ่ง Notify
 * จำสัญญาณล่าสุดลงดิสก์ เครื่องนี้เปิดใหม่ตอน Notify ตายอยู่ก็ยังแจ้งได้ โดยเริ่มนับจากเวลาที่เปิด
 */
class Watch {
  constructor(config, now, fetchImpl) {
    Object.assign(this, { config, now, fetchImpl, startedAt: now(), file: config.stateFile ? `${config.stateFile}.watch` : "", state: { last: null, alarmed: false, dryRun: config.dryRun }, busy: false });
    try {
      if (this.file && fs.existsSync(this.file)) this.state = { ...this.state, ...JSON.parse(fs.readFileSync(this.file, "utf8")) };
      // โหมดทดลองไม่ได้ส่งอะไรจริง: เปลี่ยนเป็นส่งจริงตอน Notify เงียบอยู่ต้องแจ้ง
      if (this.state.dryRun !== config.dryRun) Object.assign(this.state, { alarmed: false, dryRun: config.dryRun });
    } catch {
      log("watch_state_unreadable"); // เริ่มเฝ้าใหม่เมื่อได้สัญญาณครั้งถัดไป
    }
  }
  save(next) {
    this.state = { ...this.state, ...next };
    try {
      if (this.file) fs.writeFileSync(this.file, JSON.stringify(this.state), { mode: 0o600 });
    } catch {
      log("watch_state_save_failed");
    }
  }
  beat() {
    this.save({ last: this.now() });
  }
  async tick() {
    const { last, alarmed } = this.state;
    if (!this.config.watchRef || last === null || this.busy) return;
    const silent = this.now() - Math.max(last, this.startedAt) > this.config.watchSilentMs;
    if (silent === alarmed) return;
    if (!silent && this.now() - last > this.config.watchSilentMs) return; // เพิ่งเปิดเครื่อง ยังไม่ได้ยินสัญญาณใหม่
    const since = hhmm(last);
    const text = silent
      ? `▲ วิกฤต · ระบบ IT · NYFlow หยุดทำงาน\nไม่มีสัญญาณจาก Notify ตั้งแต่ ${since} น.\nผลกระทบ: ระหว่างนี้จะไม่มีการเตือนเตียงและสรุปเช้า`
      : `✓ ปกติ · ระบบ IT · NYFlow กลับมาส่งสัญญาณแล้ว\nได้รับสัญญาณล่าสุดเวลา ${hhmm(this.now())} น.`;
    const card = silent ? watchSilentCard(since) : null;
    const keys = keysFor(this.config, this.config.watchRef);
    this.busy = true;
    try {
      let result = this.config.dryRun ? { kind: "ok" } : await sendToMoph(this.config, keys, card || text, this.fetchImpl);
      if (!this.config.dryRun && card && result.kind === "rejected") {
        log("card_refused", { ref: this.config.watchRef, detail: result.detail });
        result = await sendToMoph(this.config, keys, text, this.fetchImpl);
      }
      log(silent ? "watch_silent" : "watch_back", { result: result.kind });
      // ส่งไม่ออกแน่นอน = ลองใหม่รอบหน้า ส่วนไม่รู้ผล = ไม่ส่งซ้ำ
      if (result.kind === "ok" || result.kind === "unknown") this.save({ alarmed: silent });
    } finally {
      this.busy = false;
    }
  }
}

export function createRelay(config, { fetchImpl = globalThis.fetch, now: clock = Date.now } = {}) {
  const watch = new Watch(config, clock, fetchImpl);
  const sent = new SentLog(config.stateFile);
  // ส่งไปแล้วแต่บันทึกผลไม่ได้: บนดิสก์ยังเป็น pending ซึ่งเปิดใหม่จะถือเป็น unknown จึงไม่ส่งซ้ำ
  const remember = (save) => {
    try {
      save();
    } catch {
      log("state_save_failed");
    }
  };
  let windowStart = Date.now();
  let windowCount = 0;
  let ackProblem = ""; // Notify ถามทุก 10 วินาที จึงบันทึกเฉพาะเมื่อปัญหาเปลี่ยน

  const server = http.createServer(async (req, res) => {
    const ip = clientIp(req);
    const url = new URL(req.url || "/", "http://relay.local");

    if (req.method === "GET" && url.pathname === "/health") {
      return reply(res, 200, {
        ok: true,
        version: VERSION,
        mode: config.dryRun ? "dry_run" : "live",
        moph_host: new URL(config.mophUrl).host,
        routes_with_keys: configuredRefs(config),
        ack_button: Boolean(config.ack),
      });
    }
    if (!["/send", "/heartbeat", "/acks", "/acks/done"].includes(url.pathname)) return reply(res, 404, { error: "not_found" });
    if (req.method !== (url.pathname === "/acks" ? "GET" : "POST")) return reply(res, 405, { error: "method_not_allowed" });
    if (config.allowFrom.length && !config.allowFrom.includes(ip)) {
      log("blocked_source", { ip });
      return reply(res, 403, { error: "source_not_allowed" });
    }
    if (!tokenMatches(config.token, req.headers.authorization)) {
      log("bad_token", { ip });
      return reply(res, 401, { error: "unauthorized" });
    }

    if (url.pathname === "/heartbeat") {
      watch.beat();
      return reply(res, 200, { ok: true, watching: Boolean(config.watchRef), dry_run: config.dryRun });
    }

    if (url.pathname.startsWith("/acks")) {
      if (!config.ack) return reply(res, 200, { enabled: false, acks: [] });
      try {
        if (req.method === "GET") return reply(res, 200, { enabled: true, acks: (await callAckSite(config, "GET", "/relay/acks", null, fetchImpl)).acks });
        await callAckSite(config, "POST", "/relay/done", JSON.parse(await readBody(req)), fetchImpl);
        return reply(res, 200, { ok: true });
      } catch (err) {
        const detail = err?.detail || "ack_site_unreachable";
        if (detail !== ackProblem) log("ack_site_problem", { detail });
        ackProblem = detail;
        return reply(res, 502, { error: detail });
      }
    }

    const now = Date.now();
    if (now - windowStart >= 60_000) {
      windowStart = now;
      windowCount = 0;
    }
    if (++windowCount > config.maxPerMinute) {
      return reply(res, 429, { error: "relay_rate_limited" }, { "retry-after": "60" });
    }

    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch (err) {
      return reply(res, err && err.status === 413 ? 413 : 400, { error: "bad_body" });
    }
    const key = typeof body.idempotency_key === "string" ? body.idempotency_key : "";
    const ref = typeof body.destination_ref === "string" ? body.destination_ref : "";
    const text = typeof body.text === "string" ? body.text : "";
    if (!/^[A-Za-z0-9:._-]{8,200}$/.test(key)) return reply(res, 422, { error: "bad_idempotency_key" });
    if (!/^[A-Za-z0-9:_-]{1,64}$/.test(ref)) return reply(res, 422, { error: "bad_destination_ref" });
    if (!text || text.length > MAX_TEXT_CHARS) return reply(res, 422, { error: "bad_text_length" });
    const meta = { ref, severity: String(body.severity || ""), len: text.length };

    const hit = findForbiddenPattern(text);
    if (hit) {
      log("blocked_privacy", { ...meta, pattern: hit });
      return reply(res, 422, { error: `forbidden_pattern:${hit}` });
    }
    const incomingFlex = body.flex !== undefined ? body.flex : null;
    if (incomingFlex !== null) {
      const flexCheck = validateFlexCard(incomingFlex);
      if (!flexCheck.ok) {
        log(flexCheck.error.startsWith("forbidden_pattern:") ? "blocked_privacy" : "bad_flex_card", { ...meta, error: flexCheck.error });
        return reply(res, 422, { error: flexCheck.error });
      }
    }

    const prev = sent.get(key);
    const hash = crypto.createHash("sha256").update(`${ref}\0${text}`).digest("hex");
    if (prev && prev.hash && prev.hash !== hash) {
      log("key_reused", meta);
      return reply(res, 422, { error: "idempotency_key_reused" }); // กุญแจเดิมแต่ข้อความหรือปลายทางเปลี่ยน: ไม่ส่ง
    }
    if (prev && prev.status === "sent") return reply(res, 200, { id: prev.ref, duplicate: true });
    if (prev) {
      // pending = กำลังส่งอยู่, unknown = ส่งแล้วไม่รู้ผล: ไม่ส่งซ้ำเพื่อกันข้อความเบิ้ล
      return reply(res, 409, { error: `already_${prev.status}` });
    }

    if (config.dryRun) {
      const id = `relay-dry-${crypto.randomUUID()}`;
      log("dry_run", { ...meta, id });
      return reply(res, 200, { id, dry_run: true });
    }

    const keys = keysFor(config, ref);
    if (!keys) {
      log("no_keys_for_route", meta);
      return reply(res, 422, { error: "route_has_no_moph_keys" });
    }

    try {
      sent.set(key, { status: "pending", hash });
    } catch {
      sent.map.delete(key);
      log("state_save_failed", meta);
      return reply(res, 503, { error: "relay_state_unavailable" }); // จำไม่ได้ว่าส่ง = ไม่ส่ง
    }
    const card = ackCard(config.ack, body, text) || incomingFlex;
    let result = await sendToMoph(config, keys, card || text, fetchImpl);
    if (card && result.kind === "rejected") {
      log("card_refused", { ...meta, detail: result.detail });
      result = await sendToMoph(config, keys, text, fetchImpl); // ปุ่มมีปัญหา แต่คำเตือนต้องไปถึง
    }
    if (result.kind === "ok") {
      const id = `relay-${crypto.randomUUID()}`;
      remember(() => sent.set(key, { status: "sent", ref: id, hash }));
      log("sent", { ...meta, id, http: result.httpStatus });
      return reply(res, 200, { id });
    }
    if (result.kind === "unknown") {
      remember(() => sent.set(key, { status: "unknown", hash }));
      log("unknown", { ...meta, detail: result.detail, shape: result.shape });
      return reply(res, 409, { error: result.detail === "moph_timeout" ? "moph_timeout_unknown" : `${result.detail}_unknown` });
    }
    remember(() => sent.delete(key));
    log("failed", { ...meta, kind: result.kind, detail: result.detail });
    if (result.kind === "rate_limited") {
      return reply(res, 429, { error: "moph_rate_limited" }, { "retry-after": String(result.retryAfter) });
    }
    if (result.kind === "retryable") return reply(res, 502, { error: result.detail });
    return reply(res, 422, { error: result.detail });
  });
  server.requestTimeout = 30_000;
  server.watchTick = () => watch.tick();
  if (config.watchRef) {
    const timer = setInterval(() => void watch.tick(), Math.min(30_000, config.watchSilentMs / 4));
    timer.unref();
    server.on("close", () => clearInterval(timer));
  }
  return server;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  loadEnvFile(process.env.RELAY_ENV_FILE || path.join(here, "relay.env"));
  if (!process.env.RELAY_STATE_FILE) process.env.RELAY_STATE_FILE = path.join(here, "relay-state.json");
  let config;
  try {
    config = readConfig();
  } catch (err) {
    console.error(`ตั้งค่าไม่ครบ: ${err.message}`);
    process.exit(1);
  }
  const [command, ...args] = process.argv.slice(2);
  if (command) {
    // คำสั่งของ IT: invite "ชื่อ" IPD|INFRA, enroll IPD|INFRA, approve-link, approver <รหัส> on|off, people, revoke <รหัส>
    try {
      if (!config.ack) throw new Error("ยังไม่ได้ตั้งค่า ACK_URL, ACK_LIFF_ID และ ACK_SECRET");
      if (command === "invite") console.log(`ส่งลิงก์นี้ให้เจ้าตัวทางแชทส่วนตัวเท่านั้น ใช้ได้ครั้งเดียวใน 7 วัน\n${inviteLink(config.ack, args[0], args.slice(1))}`);
      else if (command === "people") for (const p of (await callAckSite(config, "GET", "/relay/people")).people) console.log(`${p.id}  ${p.scopes}  ${p.name}${p.approver ? "  (ผู้อนุมัติ)" : ""}`);
      else if (command === "enroll") console.log(`ทำ QR จากลิงก์นี้ ใช้ได้ 30 วัน ทุกคนต้องรออนุมัติ\n${enrollLink(config.ack, args[0])}`);
      else if (command === "approve-link") console.log(`หน้าอนุมัติ เปิดได้เฉพาะผู้อนุมัติ ใช้ได้ 1 ปี\n${approveLink(config.ack)}`);
      else if (command === "approver" && ["on", "off"].includes(args[1])) console.log((await callAckSite(config, "POST", "/relay/approver", { id: args[0], on: args[1] === "on" })).changed ? "บันทึกแล้ว" : "ไม่พบรหัสนี้");
      else if (command === "revoke") console.log((await callAckSite(config, "POST", "/relay/revoke", { id: args[0] })).revoked ? "ยกเลิกสิทธิ์แล้ว" : "ไม่พบรหัสนี้");
      else throw new Error('คำสั่งที่ใช้ได้: invite "ชื่อ" IPD | enroll IPD | approve-link | approver <รหัส> on | people | revoke <รหัส>');
      process.exit(0);
    } catch (err) {
      console.error(err.detail || err.message);
      process.exit(1);
    }
  }
  let relay;
  try {
    relay = createRelay(config);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  relay.listen(config.port, config.host, () => {
    log("started", {
      version: VERSION,
      listen: `${config.host}:${config.port}`,
      mode: config.dryRun ? "dry_run" : "live",
      routes_with_keys: configuredRefs(config),
      allow_from: config.allowFrom,
    });
  });
}
