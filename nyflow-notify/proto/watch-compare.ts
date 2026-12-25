/** เทียบผู้เฝ้า 2 วิธีกับเหตุเสียแบบเดียวกัน: Notify, เครื่องช่วยส่ง และหน้า /health เป็นตัวจริง นาฬิกาจำลอง ปลายทางปลอม */
import http from "node:http"; import path from "node:path"; import fs from "node:fs"; import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url"; import type { AddressInfo } from "node:net";
const here = path.dirname(fileURLToPath(import.meta.url));
const src = (f: string) => import(pathToFileURL(path.resolve(here, process.argv[2] ?? "../src", f)).href);
const { NotifyScheduler } = await src("scheduler.ts"), { InMemoryNotifyStore } = await src("store.ts"), { SandboxWebhookAdapter } = await src("sandboxAdapter.ts"), { createNotifyHttpServer } = await src("httpServer.ts"), { mapNyflowServerToSnapshots } = await src("collectors.ts");
const { createRelay, readConfig } = await import(pathToFileURL(path.resolve(here, "../../nyflow-relay/relay.mjs")).href);
const { createWatch } = await import(pathToFileURL(path.join(here, "watch.mjs")).href);
const write = process.stdout.write.bind(process.stdout); process.stdout.write = (() => true) as typeof process.stdout.write;
const up = (s: http.Server, port = 0) => new Promise<number>((r) => s.listen(port, "127.0.0.1", () => r((s.address() as AddressInfo).port)));
const down = async (s: http.Server) => { s.closeAllConnections(); await new Promise((r) => s.close(r)); };
const FAULTS = ["ไม่มีเหตุ (รีสตาร์ต 5 นาที)", "Notify หยุด", "Notify ค้าง หน้าเว็บยังเปิด", "ฐานข้อมูลของ Notify ล่ม", "เครื่อง NYFlow ดับ", "เครื่องช่วยส่งดับ", "อินเทอร์เน็ตออกไม่ได้", "Notify หยุด และเครื่องเฝ้าดับด้วย", "ดึงข้อมูลค้าง แต่ส่วนส่งข้อความยังเดิน"];
const rows = [];
for (const [f, name] of FAULTS.entries()) {
  const t0 = Date.parse("2027-01-12T09:00:00+07:00"); let now = t0;
  const got: { min: number; text: string }[] = []; let netOff = false, dbOff = false, hang = false;
  const moph = http.createServer((q, s) => { let b = ""; q.on("data", (c) => (b += c)).on("end", () => { got.push({ min: (now - t0) / 60_000 - 30, text: JSON.parse(b).messages[0].text }); s.setHeader("content-type", "application/json"); s.end('{"message_code":200}'); }); });
  const mophPort = await up(moph), tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nywatch-")), token = "synthetic-token-0123456789abcdef";
  const cfg = readConfig({ RELAY_TOKEN: token, RELAY_DRY_RUN: "false", RELAY_ALLOW_LOCAL_MOPH: "true", MOPH_NOTIFY_URL: `http://127.0.0.1:${mophPort}/`, RELAY_STATE_FILE: path.join(tmp, "s.json"), RELAY_MAX_PER_MIN: "9999", RELAY_WATCH_REF: "sandbox:it-ops", RELAY_WATCH_SILENT_MIN: "10",
    MOPH_CLIENT_KEY_SANDBOX_IT_OPS: "a", MOPH_SECRET_KEY_SANDBOX_IT_OPS: "b", MOPH_CLIENT_KEY_SANDBOX_IPD_OPS: "c", MOPH_SECRET_KEY_SANDBOX_IPD_OPS: "d" });
  const fetchImpl = (u: string, o: RequestInit) => { if (netOff) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENETUNREACH" } }); return fetch(u, o); };
  let relay = createRelay(cfg, { now: () => now, fetchImpl }); const relayPort = await up(relay);
  const mem = new InMemoryNotifyStore();
  await mem.saveRule({ id: "INS-002", module: "INSIGHT", name: "bed", metric_key: "bed_occupancy_pct", scope: "IPD", comparator: "GTE", threshold: 90, persistence_sec: 600, recovery_threshold: 85, recovery_sec: 600, cooldown_sec: 900, severity: "WARNING", enabled: true, dry_run: false, data_available: true, unavailable_reason: null, revision: 1 });
  await mem.saveRoute({ id: "r", channel_id: "c", unit: "IPD", severity_filter: ["WARNING"], destination_ref: "sandbox:ipd-ops", approved_by: "x", sandbox: true, enabled: true });
  const store = new Proxy(mem, { get: (t: any, k) => typeof t[k] !== "function" ? t[k] : (...a: unknown[]) => { if (dbOff) throw new Error("db down"); return t[k](...a); } });
  // เตียงเต็มเริ่มนาทีที่ +5 หลังเกิดเหตุ เพื่อดูว่ามีคนรู้ก่อนเรื่องจริงหายไปไหม
  const collector = { collect: async (nowIso: string) => { if (hang) return new Promise(() => {}); const s = new Date(now + 7 * 36e5).toISOString().slice(0, 16).replace("T", " "); return mapNyflowServerToSnapshots({ health: { data: "ok", fetchedAt: s }, data: { status: { fetchedAt: s }, today: { rounded: true, balanced: true, missing: [], ward: { used: now - t0 >= 35 * 60_000 ? 75 : 60, rows: [["W", 60, 80, 0, 0]] } } }, nowIso }); } };
  const mk = () => new NotifyScheduler({ store, collector, workerId: "w", adapter: new SandboxWebhookAdapter({ store, endpointUrl: `http://127.0.0.1:${relayPort}/send`, bearerToken: token, allowLocalHttp: true }), heartbeat: { url: `http://127.0.0.1:${relayPort}/heartbeat`, token } });
  let sched = mk(), run = true, relayOn = true, webOn = true;
  const web = () => createNotifyHttpServer({ api: {} as never, store, scheduler: sched, resolveActor: () => null, adapterMode: "sandbox" } as never);
  let site = web(); const sitePort = await up(site);
  const check = createWatch({ notifyUrl: `http://127.0.0.1:${sitePort}`, relayUrl: `http://127.0.0.1:${relayPort}`, now: () => now });
  let b: { min: number; text: string } | null = null;
  for (let m = -30; m < 60; m++) {
    now = t0 + (m + 30) * 60_000;
    if (m === 0) {
      if (f === 0 || f === 1 || f === 4 || f === 7) { run = false; await down(site); webOn = false; }
      if (f === 2) run = false; if (f === 3) dbOff = true;
      if (f === 8) hang = true; if (f === 5) { await down(relay); relayOn = false; } if (f === 6) netOff = true;
    }
    if (f === 0 && m === 5) { sched = mk(); site = web(); await up(site, sitePort); webOn = run = true; }
    if (run) { const iso = new Date(now).toISOString(); const c = sched.runCollectOnce(iso); if (!hang) await c; await sched.runWorkerOnce(iso); }
    if (relayOn) await relay.watchTick();
    if (!(f === 7 && m >= 0)) { const bad = await check(); if (bad.length && !b) b = { min: m, text: bad.join(" / ") }; }
  }
  const a = got.find((g) => g.text.includes("ไม่มีสัญญาณ"));
  rows.push({ fault: name, now: "ไม่มีใครรู้", A: a ? a.min : null, B: b?.min ?? null, Btext: b?.text ?? null, bedAlertArrived: got.some((g) => g.text.includes("เตียงใกล้เต็ม")) });
  if (relayOn) await down(relay); if (webOn) await down(site); await down(moph); fs.rmSync(tmp, { recursive: true });
}
write(JSON.stringify(rows, null, 1) + "\n"); process.exit(0);
