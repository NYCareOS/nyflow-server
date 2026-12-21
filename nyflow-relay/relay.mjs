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

export const VERSION = "0.1.0";
const DEFAULT_MOPH_URL = "https://morpromt2f.moph.go.th/api/notify/send";
const MAX_BODY_BYTES = 16 * 1024;
const MAX_TEXT_CHARS = 1900;
const STATE_TTL_MS = 48 * 3600 * 1000;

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
  const allowFrom = (env.RELAY_ALLOW_FROM || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    token,
    host: env.RELAY_HOST || "0.0.0.0",
    port: Number(env.RELAY_PORT || 8096),
    dryRun: env.RELAY_DRY_RUN !== "false",
    mophUrl: mophUrl.toString(),
    mophTimeoutMs: Number(env.MOPH_TIMEOUT_MS || 6000),
    allowFrom,
    maxPerMinute: Number(env.RELAY_MAX_PER_MIN || 30),
    stateFile: env.RELAY_STATE_FILE || "",
    env,
  };
}

function keysFor(config, ref) {
  const suffix = refToEnvSuffix(ref);
  const clientKey = config.env[`MOPH_CLIENT_KEY_${suffix}`];
  const secretKey = config.env[`MOPH_SECRET_KEY_${suffix}`];
  return clientKey && secretKey ? { clientKey, secretKey } : null;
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

/** จำ idempotency key ที่ส่งแล้ว กันส่งซ้ำเมื่อ NYFlow Notify ลองใหม่ */
class SentLog {
  constructor(file) {
    this.file = file;
    this.map = new Map();
    if (file && fs.existsSync(file)) {
      try {
        for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(file, "utf8")))) this.map.set(k, v);
      } catch {
        // ไฟล์เสีย เริ่มใหม่ ไม่ทำให้บริการล้ม
      }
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
    if (v.status !== "pending") this.save();
  }
  delete(k) {
    this.map.delete(k);
  }
  save() {
    if (!this.file) return;
    this.prune();
    const keep = {};
    for (const [k, v] of this.map) if (v.status !== "pending") keep[k] = v;
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(keep));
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

/** ส่งหนึ่งข้อความไป MOPH Notify ตามแบบ namyuen-rm-worker src/server/moph.js */
export async function sendToMoph(config, keys, text, fetchImpl = globalThis.fetch) {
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
      body: JSON.stringify({ messages: [{ type: "text", text }] }),
      signal: AbortSignal.timeout(config.mophTimeoutMs),
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : "Error";
    if (name === "TimeoutError" || name === "AbortError") return { kind: "unknown", detail: "moph_timeout" };
    return { kind: "retryable", detail: "moph_network_error" };
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    // บางครั้งไม่มี JSON
  }
  const code = data && typeof data === "object" ? data.message_code : undefined;
  if (res.ok && (code === undefined || code === null || Number(code) === 200)) {
    return { kind: "ok", httpStatus: res.status };
  }
  if (res.status === 429) return { kind: "rate_limited", retryAfter: res.headers.get("retry-after") || "60" };
  if (res.status >= 500) return { kind: "retryable", detail: `moph_http_${res.status}` };
  return { kind: "rejected", detail: res.ok ? `moph_message_code_${code}` : `moph_http_${res.status}` };
}

export function createRelay(config, { fetchImpl = globalThis.fetch } = {}) {
  const sent = new SentLog(config.stateFile);
  let windowStart = Date.now();
  let windowCount = 0;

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
      });
    }
    if (url.pathname !== "/send") return reply(res, 404, { error: "not_found" });
    if (req.method !== "POST") return reply(res, 405, { error: "method_not_allowed" });
    if (config.allowFrom.length && !config.allowFrom.includes(ip)) {
      log("blocked_source", { ip });
      return reply(res, 403, { error: "source_not_allowed" });
    }
    if (!tokenMatches(config.token, req.headers.authorization)) {
      log("bad_token", { ip });
      return reply(res, 401, { error: "unauthorized" });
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

    const prev = sent.get(key);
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

    sent.set(key, { status: "pending" });
    const result = await sendToMoph(config, keys, text, fetchImpl);
    if (result.kind === "ok") {
      const id = `relay-${crypto.randomUUID()}`;
      sent.set(key, { status: "sent", ref: id });
      log("sent", { ...meta, id, http: result.httpStatus });
      return reply(res, 200, { id });
    }
    if (result.kind === "unknown") {
      sent.set(key, { status: "unknown" });
      log("unknown", { ...meta, detail: result.detail });
      return reply(res, 409, { error: "moph_timeout_unknown" });
    }
    sent.delete(key);
    log("failed", { ...meta, kind: result.kind, detail: result.detail });
    if (result.kind === "rate_limited") {
      return reply(res, 429, { error: "moph_rate_limited" }, { "retry-after": String(result.retryAfter) });
    }
    if (result.kind === "retryable") return reply(res, 502, { error: result.detail });
    return reply(res, 422, { error: result.detail });
  });
  server.requestTimeout = 30_000;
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
  createRelay(config).listen(config.port, config.host, () => {
    log("started", {
      version: VERSION,
      listen: `${config.host}:${config.port}`,
      mode: config.dryRun ? "dry_run" : "live",
      routes_with_keys: configuredRefs(config),
      allow_from: config.allowFrom,
    });
  });
}
