/**
 * เล่นหนึ่งวันสมมติผ่านโค้ดจริงทั้งสาย: ฟังก์ชันจริงของ Insight -> collector -> กฎ -> PostgreSQL -> worker -> HTTP -> relay จริง -> MOPH ปลอม
 * node --import tsx proto/day.ts <SCENARIO> <JSON: {src, relay, policy, exactBeds, heartbeat, db, out}>
 */
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import pg from "pg";

const here = path.dirname(fileURLToPath(import.meta.url));
const [dayId, rawCfg] = process.argv.slice(2);
const cfg = JSON.parse(rawCfg ?? "{}") as { src?: string; relay?: string; policy?: Record<string, unknown>; db: string; out: string; exactBeds?: boolean; heartbeat?: boolean };
const S = JSON.parse(fs.readFileSync(path.join(here, "scenarios.json"), "utf8"));
S.days.push(...JSON.parse(fs.readFileSync(path.join(here, "scenarios-extra.json"), "utf8")).days);
const D = S.days.find((d: { id: string }) => d.id === dayId);
if (!D) throw new Error("no such day");
const src = (f: string) => import(pathToFileURL(path.resolve(here, cfg.src ?? "../src", f)).href);
const { NyflowServerCollector } = await src("collectors.ts");
const { NotifyScheduler } = await src("scheduler.ts");
const { PostgresNotifyStore } = await src("store.ts");
const { SandboxWebhookAdapter } = await src("sandboxAdapter.ts");
const { createRelay, readConfig } = await import(pathToFileURL(path.resolve(here, cfg.relay ?? "../../nyflow-relay/relay.mjs")).href);
const insightApp = path.resolve(here, "../../nyflow-insight/app");
const { todayOut } = await import(path.join(insightApp, "publish.mjs"));
const { bedsOf, createInternalServer } = await import(path.join(insightApp, "internal.mjs"));
const { statusOf, healthWord } = await import(path.join(insightApp, "health.mjs"));

const mins = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
const base = Date.parse(`${S.date}T00:00:00+07:00`);
let now = base; // นาฬิกาจำลอง
const iso = () => new Date(now).toISOString();
const clockText = (ms = now) => new Date(ms + 7 * 36e5).toISOString().slice(11, 19);
const minuteOf = (ms: number) => (ms - base) / 60_000;
type Fault = { kind: string; from: string; to: string };
const on = (kind: string, ms = now) => (D.faults ?? []).some((f: Fault) => f.kind === kind && minuteOf(ms) >= mins(f.from) && minuteOf(ms) < mins(f.to));
const bedsAt = (ms: number): number => D.beds.filter((b: [string, number]) => mins(b[0]) <= minuteOf(ms)).at(-1)[1];

// ---------- Insight: วงจรดึงทุก 5 นาที (+7 วินาทีที่ใช้ดึง) ด้วยฟังก์ชันจริง ----------
const thai = (ms: number) => new Date(ms + 7 * 36e5).toISOString().slice(0, 16).replace("T", " ");
let state: any = { fetchedAt: null, latest: null, lag: null, today: null };
let exact: { fetchedAt: string; used: number; open: number } | null = null;
let error: string | null = null, nextFetch = 0, wasBlank = false;
function rawReport() {
  const used = bedsAt(now), a = Math.min(40, Math.ceil(used / 2)), h = Math.max(0, minuteOf(now) - 7 * 60);
  return { from: S.date, until: S.date, balanced: true, missing: [],
    clin: [{ id: "10100", label: "OPD", n: Math.round(h * 0.6) + 12 }, { id: "20100", label: "ER", n: Math.round(minuteOf(now) / 20) }],
    ward: { used, rows: [["Ward1", a, 40, 3, 2], ["Ward2", used - a, 40, 2, 4]] } };
}
function insightTick() {
  const blank = on("insight_blank_start");
  if (blank && !wasBlank) { state = { fetchedAt: null, latest: null, lag: null, today: null }; exact = null; error = null; }
  if (wasBlank && !blank) nextFetch = now;
  wasBlank = blank;
  if (blank || now < nextFetch) return; // ดึงรอบแรกยังค้างอยู่
  nextFetch = now + 5 * 60_000 + 7_000;
  if (on("hiwin_down")) { error = "network"; return; }
  const raw = rawReport(), stopped = on("replica_stopped");
  state = { fetchedAt: thai(now), latest: thai(stopped ? base + mins(D.faults.find((f: Fault) => f.kind === "replica_stopped").from) * 60_000 : now - 60_000), lag: stopped ? -1 : 2, today: todayOut(raw, "round5") };
  exact = bedsOf(raw, state.fetchedAt);
  error = null;
}
const status = () => statusOf({ state, error, now, every: 5, staleDay: 30, staleNight: 120, lagMax: 15 });
// ช่องภายในตัวจริงของ Insight บนพอร์ตชั่วคราว
const internalKey = "synthetic_internal_key_0123456789abcdef";
const internal = createInternalServer(internalKey, () => exact);
await new Promise<void>((r) => internal.listen(0, "127.0.0.1", r));
const internalUrl = `http://127.0.0.1:${(internal.address() as AddressInfo).port}`;
const insightFetch = async (url: string, init?: RequestInit) => {
  if (on("insight_off")) throw new TypeError("fetch failed");
  if (url.startsWith(internalUrl)) return fetch(url, init);
  const p = new URL(url).pathname, s = status();
  if (p === "/health") return Response.json({ web: "ok", data: healthWord(s, state.today), fetchedAt: s.fetchedAt });
  if (p === "/api/data") return Response.json({ status: s, today: state.today, week: null });
  return new Response("", { status: 404 });
};

// ---------- MOPH ปลอม: จดทุกข้อความที่ถึงมือผู้รับจริง ----------
const line: { at: string; to: string; text: string; raw?: string }[] = [];
const WHO: Record<string, string> = { "fake-HOSPITAL": "BRIEF", "fake-IPD": "IPD", "fake-IT": "IT" };
const moph = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c) => chunks.push(c)).on("end", () => {
    const raw = Buffer.concat(chunks).toString();
    const msg = JSON.parse(raw).messages[0];
    const text = msg.type === "flex" ? msg.altText : msg.text;
    const lost = on("moph_slow_lost");
    if (!lost) line.push({ at: clockText(), to: WHO[String(req.headers["client-key"])] ?? "?", text, raw });
    if (lost || on("moph_slow_received")) { setTimeout(() => res.destroy(), 400); return; }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ message_code: 200 }));
  });
});
await new Promise<void>((r) => moph.listen(0, "127.0.0.1", r));
const mophUrl = `http://127.0.0.1:${(moph.address() as AddressInfo).port}/send`;

// ---------- relay จริง เปิดปิดได้ จำสถานะลงไฟล์เหมือนของจริง ----------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nyalarm-"));
const token = "synthetic-token-0123456789abcdef";
const relayEnv: Record<string, string> = {
  RELAY_TOKEN: token, RELAY_DRY_RUN: "false", RELAY_ALLOW_LOCAL_MOPH: "true", MOPH_NOTIFY_URL: mophUrl, MOPH_TIMEOUT_MS: "120", RELAY_MAX_PER_MIN: "100000", RELAY_STATE_FILE: path.join(tmp, "state.json"),
  MOPH_CLIENT_KEY_SANDBOX_HOSPITAL_BRIEF: "fake-HOSPITAL", MOPH_SECRET_KEY_SANDBOX_HOSPITAL_BRIEF: "s1",
  MOPH_CLIENT_KEY_SANDBOX_IPD_OPS: "fake-IPD", MOPH_SECRET_KEY_SANDBOX_IPD_OPS: "s2",
  MOPH_CLIENT_KEY_SANDBOX_IT_OPS: "fake-IT", MOPH_SECRET_KEY_SANDBOX_IT_OPS: "s3",
  ...(cfg.heartbeat ? { RELAY_WATCH_REF: "sandbox:it-ops", RELAY_WATCH_SILENT_MIN: "10" } : {}),
};
const realLog = process.stdout.write.bind(process.stdout);
process.stdout.write = (() => true) as typeof process.stdout.write; // relay เขียน log ทุกข้อความ ไม่ใช้ในการทดลอง
let relay: any = null, relayPort = 0;
async function relayUp() {
  relay = createRelay(readConfig(relayEnv), { now: () => now });
  await new Promise<void>((r) => relay.listen(relayPort, "127.0.0.1", r));
  relayPort = relay.address().port;
}
async function relayDown() { relay.closeAllConnections(); await new Promise((r) => relay.close(r)); relay = null; }
await relayUp();
const relayUrl = `http://127.0.0.1:${relayPort}`;

// ---------- Notify จริงบน PostgreSQL ----------
const pool = new pg.Pool({ connectionString: cfg.db, max: 4 });
const store = new PostgresNotifyStore(pool);
await pool.query("UPDATE notify.alert_rules SET enabled = true, dry_run = $1 WHERE id IN ('INS-001','INS-002','MON-001')", [Boolean(D.trial)]);
let sched: any = null;
const errors: string[] = [];
const logs: string[] = [];
const keep = (e: string, f?: unknown) => { logs.push(`${e} ${JSON.stringify(f ?? {})}`); };
const logger = { info: keep, warn: keep, error: (e: string, f?: unknown) => errors.push(`${clockText()} ${e} ${JSON.stringify(f ?? {})}`) };
function notifyUp() {
  const adapter = new SandboxWebhookAdapter({ store, endpointUrl: `${relayUrl}/send`, bearerToken: token, allowLocalHttp: true });
  const collector = new NyflowServerCollector({ baseUrl: "http://insight.local", fetchImpl: insightFetch, ...(cfg.exactBeds ? { internalUrl, internalKey } : {}) });
  sched = new NotifyScheduler({ store, adapter, collector, workerId: "sim", logger, ...(cfg.policy ? { policy: cfg.policy } : {}),
    ...(cfg.heartbeat ? { heartbeat: { url: `${relayUrl}/heartbeat`, token } } : {}) });
}

// ทุกอย่างที่คนเห็นได้ต้องมาจากเลขปัด: สถานะที่หน้าเว็บอ่าน และข้อความ LINE (เปิด 80 เตียง ใช้ = หาร 5 ลงตัวเสมอ)
const leaks = new Set<string>();
function checkLeak() {
  const snap = sched.getHealth().latestSnapshots?.["bed_occupancy_pct:IPD"];
  if (!snap) return;
  if ("display_value" in snap) leaks.add("สถานะมี display_value");
  if (snap.value !== null && Math.abs((snap.value * 80) / 100 / 5 - Math.round((snap.value * 80) / 100 / 5)) > 0.01) leaks.add(`สถานะมีเลขตรง ${snap.value}`);
}
const textLeaks = (t: string) => [...t.matchAll(/(?:ใช้ราว|ว่างราว|\(ใช้) (\d+)/g)].some((m) => Number(m[1]) % 5 !== 0);

const begin = base + mins(D.from) * 60_000, end = base + mins(D.to) * 60_000;
const started = Date.now();
const settle = () => relay?.watchTick?.();
for (now = begin; now < end; now += 60_000) {
  const minute = now;
  insightTick();
  if (on("relay_down") && relay) await relayDown();
  if (!on("relay_down") && !relay) await relayUp();
  if (on("notify_down")) sched = null;
  else {
    if (!sched) notifyUp();
    now = minute + 20_000;
    await sched.runCollectOnce(iso());
    if (cfg.exactBeds) checkLeak();
    for (let i = 0; i < 4; i++) { // worker ทุก 10 วินาที แต่ข้ามรอบที่คิวว่าง
      now = minute + 21_000 + i * 10_000;
      const due = await pool.query("SELECT 1 FROM notify.notification_outbox WHERE state IN ('PENDING','RETRY_WAIT','PROCESSING') LIMIT 1");
      if (!due.rowCount && i > 0) break;
      await sched.runWorkerOnce(iso());
    }
  }
  now = minute + 59_000;
  await settle();
  now = minute;
}

// ---------- ถามซ้ำ: ส่งกุญแจเดิมทุกตัวไป relay อีกครั้ง ต้องไม่มีข้อความเพิ่มที่ปลายทาง ----------
const q = async (sql: string) => (await pool.query(sql)).rows;
const outbox = await q(`SELECT o.id, o.idempotency_key, o.state, o.attempts, o.payload, o.created_at, r.destination_ref, e.event_type, e.created_at AS event_at, i.rule_id, i.id AS incident_id
  FROM notify.notification_outbox o JOIN notify.alert_events e ON e.id = o.event_id JOIN notify.alert_incidents i ON i.id = e.incident_id JOIN notify.notification_routes r ON r.id = o.route_id ORDER BY e.created_at`);
const before = line.length;
if (!relay) await relayUp();
D.faults = [];
for (const o of outbox.filter((x) => ["ACCEPTED_BY_PROVIDER", "UNKNOWN"].includes(x.state))) {
  await fetch(`${relayUrl}/send`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ idempotency_key: o.idempotency_key, destination_ref: o.destination_ref, text: o.payload.text }) }).then((r) => r.text());
}
const replayed = line.length - before;
if (cfg.exactBeds) {
  if (outbox.some((o) => textLeaks(JSON.stringify(o.payload))) || line.some((m) => textLeaks(m.raw ?? m.text))) leaks.add("ข้อความมีเลขตรง");
  if (logs.some((l) => /occupancy|"used"|"value"/.test(l))) leaks.add("log มีเลขเตียง");
  errors.push(...[...leaks].map((l) => `เลขตรงหลุด: ${l}`));
}
const incidents = await q("SELECT * FROM notify.alert_incidents ORDER BY created_at");
fs.writeFileSync(cfg.out, JSON.stringify({ day: dayId, line: line.slice(0, before).map(({ at, to, text }) => ({ at, to, text })), replayed, errors,
  outbox: outbox.map((o) => ({ key: o.idempotency_key, state: o.state, attempts: o.attempts, text: o.payload.flex ? o.payload.flex.altText : o.payload.text, dry_run: o.payload.dry_run, to: { "sandbox:hospital-brief": "BRIEF", "sandbox:ipd-ops": "IPD", "sandbox:it-ops": "IT" }[o.destination_ref as string], type: o.event_type, rule: o.rule_id, at: clockText(o.event_at.getTime()) })),
  incidents: incidents.map((i) => ({ rule: i.rule_id, state: i.state, reason: i.resolution_reason, opened: i.opened_at && clockText(i.opened_at.getTime()), resolved: i.resolved_at && clockText(i.resolved_at.getTime()), trial: i.trial ?? false })) }, null, 1));
internal.closeAllConnections(); internal.close(); await relayDown(); moph.closeAllConnections(); moph.close(); await pool.end();
fs.rmSync(tmp, { recursive: true, force: true });
realLog(`${dayId} ${((Date.now() - started) / 1000).toFixed(1)}s line=${before}\n`);
process.exit(0);
