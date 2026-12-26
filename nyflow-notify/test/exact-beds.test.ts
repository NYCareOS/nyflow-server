import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import {
  DEFAULT_POLICY, InMemoryNotifyStore, NotifyApiService, NotifyScheduler, NyflowServerCollector, SandboxWebhookAdapter,
  bedsLeftText, matchingExact, relayHeartbeatUrl, reminderDue, type Actor, type AlertRule, type NotificationRoute,
} from "../src/index.js";

const KEY = "synthetic_internal_key_0123456789abcdef";
const T0 = Date.parse("2026-12-21T03:00:00.000Z"); // 10:00 in Bangkok
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
const thai = (min: number) => new Date(T0 + min * 60_000 + 7 * 36e5).toISOString().slice(0, 16).replace("T", " ");
const ADMIN: Actor = { id: "adm-1", role: "NOTIFY_ADMIN" };
const RULE: AlertRule = {
  id: "INS-002", module: "INSIGHT", name: "เตียงใกล้เต็ม", metric_key: "bed_occupancy_pct", scope: "IPD", comparator: "GTE", threshold: 90, persistence_sec: 600,
  recovery_threshold: 85, recovery_sec: 600, cooldown_sec: 900, severity: "WARNING", enabled: true, dry_run: false, data_available: true, unavailable_reason: null, revision: 1,
};
const ROUTE: NotificationRoute = { id: "rt", channel_id: "ch", unit: "IPD", severity_filter: ["WARNING"], destination_ref: "sandbox:ipd-ops", approved_by: "a", sandbox: true, enabled: true };

const round5 = (n: number) => Math.round(n / 5) * 5;
const data = (used: number, fetchedAt: string, rounded = true) => ({
  status: { fetchedAt }, today: { rounded, balanced: true, missing: [], clin: [], ward: { used: rounded ? round5(used) : used, rows: [["A", 0, 40, 0, 0], ["B", 0, 40, 0, 0]] } },
});

/** Fake Insight: `used` is the true count; the public side only ever shows it rounded. */
function insight(state: { used: number; min: number; internal?: () => unknown; calls?: string[] }): typeof fetch {
  return (async (url: string, init?: RequestInit) => {
    const u = new URL(url), auth = new Headers(init?.headers).get("authorization");
    state.calls?.push(u.host + u.pathname);
    if (u.host === "internal:8091") {
      assert.equal(auth, `Bearer ${KEY}`);
      const body = state.internal ? state.internal() : { fetchedAt: thai(state.min), used: state.used, open: 80 };
      return body ? Response.json(body) : new Response("", { status: 503 });
    }
    assert.ok(!auth?.includes(KEY), "the internal key never goes to the public side");
    return u.pathname === "/health" ? Response.json({ data: "ok", fetchedAt: thai(state.min) }) : Response.json(data(state.used, thai(state.min)));
  }) as unknown as typeof fetch;
}
const collector = (fetchImpl: typeof fetch, internal = true) =>
  new NyflowServerCollector({ baseUrl: "http://server:8080", viewPassword: "view", fetchImpl, ...(internal ? { internalUrl: "http://internal:8091", internalKey: KEY } : {}) });

describe("bed text", () => {
  it("never reads as completely full while two beds may be free", () => {
    const table: [number, number, boolean, string][] = [
      [80, 80, true, "ว่างไม่เกิน 2 จาก 80 เตียง อาจเต็มแล้ว"],
      [75, 78, true, "ว่างราว 3 จาก 78 เตียง (ใช้ราว 75)"],
      [75, 80, true, "ว่างราว 5 จาก 80 เตียง (ใช้ราว 75)"],
      [70, 80, true, "ว่างราว 10 จาก 80 เตียง (ใช้ราว 70)"],
      [85, 80, true, "เต็ม 80 เตียง"],
      [78, 80, false, "ว่าง 2 จาก 80 เตียง (ใช้ 78)"],
      [80, 80, false, "เต็ม 80 เตียง (ใช้ 80)"],
      [82, 80, false, "เต็ม 80 เตียง (ใช้ 82)"],
    ];
    for (const [used, open, rounded, want] of table) assert.equal(bedsLeftText(used, open, rounded), want);
  });
  it("is true for every real count behind a rounded one", () => {
    for (let used = 0; used <= 80; used++) {
      const text = bedsLeftText(round5(used), 80, true), most = /ไม่เกิน (\d+)/.exec(text);
      if (most) assert.ok(80 - used <= Number(most[1]), `${used}: ${text}`);
      assert.ok(!text.startsWith("เต็ม"), `${used}: ${text}`);
    }
  });
});

describe("exact beds decide, rounded beds are shown", () => {
  it("accepts the internal count only when it is the same reading", () => {
    const d = data(73, thai(0)) as never;
    const good = { fetchedAt: thai(0), used: 73, open: 80 };
    assert.deepEqual(matchingExact(good, d), good);
    for (const bad of [null, "73", {}, { ...good, fetchedAt: thai(1) }, { ...good, open: 79 }, { ...good, used: 78 }, { ...good, used: 73.4 }, { ...good, used: -1 }, { ...good, fetchedAt: undefined }]) assert.equal(matchingExact(bad, d), null);
  });

  it("reads again once when Insight refreshed in between, then falls back to the rounded count", async () => {
    let n = 0;
    const once = await collector(insight({ used: 73, min: 0, internal: () => ({ fetchedAt: n++ ? thai(0) : thai(-5), used: 73, open: 80 }) })).collect(at(0));
    assert.equal(once.bedNumbers, "exact_internal");
    assert.equal(once.snapshots[0]!.value, 91.25);
    assert.equal(once.snapshots[0]!.display_value, 93.8);
    const calls: string[] = [];
    const down = await collector(insight({ used: 73, min: 0, internal: () => null, calls })).collect(at(0));
    assert.equal(down.bedNumbers, "rounded_fallback");
    assert.equal(down.snapshots[0]!.value, 93.8);
    assert.equal(calls.filter((c) => c.startsWith("internal")).length, 2);
    assert.equal((await collector(insight({ used: 73, min: 0 }), false).collect(at(0))).bedNumbers, "rounded");
  });

  it("alarms at the true 72 of 80 while no text, web answer or log carries an exact number", async () => {
    const store = new InMemoryNotifyStore();
    await store.saveRule(RULE);
    await store.saveRoute(ROUTE);
    const state = { used: 71, min: 0 }, logs: unknown[] = [], sent: string[] = [];
    const log = (...a: unknown[]) => { logs.push(a); };
    const sched = new NotifyScheduler({
      store, collector: collector(insight(state)), workerId: "w", logger: { info: log, warn: log, error: log },
      adapter: { mode: "mock", send: async (r: { payload: { text: string } }) => { sent.push(r.payload.text); return { kind: "accepted", providerRef: "x" }; } } as never,
    });
    const api = new NotifyApiService(store), seen: unknown[] = [];
    const run = async (from: number, to: number, used: number) => {
      for (let m = from; m <= to; m++) {
        Object.assign(state, { used, min: m });
        await sched.runCollectOnce(at(m));
        await sched.runWorkerOnce(at(m));
        seen.push(sched.getHealth(), await api.listIncidents(ADMIN), await api.getSummary(ADMIN), await api.getAlertStrip(ADMIN));
      }
    };
    await run(0, 15, 71);
    assert.equal((await store.listIncidents()).length, 0, "71 of 80 is below 90%");
    await run(16, 30, 72); // shown as 70 of 80
    assert.equal((await store.listIncidents())[0]!.state, "OPEN");
    assert.match(sent[0]!, /ข้อมูลจริงถึงเกณฑ์ >= 90% · แสดงเลขปัด/);
    await run(31, 32, 78);
    assert.equal(sent.length, 2, "opened, then worse at once");
    assert.match(sent[1]!, /^▲ แย่ลงอีก · หอผู้ป่วยใน \(IPD\)/);
    await run(33, 50, 61);
    assert.equal((await store.listIncidents())[0]!.state, "RESOLVED");
    assert.equal((await store.listIncidents())[0]!.last_notified_value ?? null, null, "the exact value is forgotten when the alarm ends");
    const outboxRows = await store.listOutbox();
    assert.equal(outboxRows.map((o) => Boolean(o.payload.flex)).join(","), "true,true,false", "OPENED and worse REMINDER have Flex; RECOVERY is plain text only");
    assert.equal(outboxRows[0]!.payload.flex?.contents.header?.backgroundColor, "#FEF3C7");
    assert.equal(outboxRows[1]!.payload.flex?.contents.header?.backgroundColor, "#991B1B");
    for (const text of sent) for (const m of text.matchAll(/(?:ใช้ราว|ว่างราว) (\d+)/g)) assert.equal(Number(m[1]) % 5, 0, text);
    // 71, 72, 78 and 61 of 80 as percentages
    const all = JSON.stringify([seen, logs, sent, outboxRows]);
    for (const exact of ["88.75", "88.8", "97.5", "76.25", "76.3", "display_value"]) assert.ok(!all.includes(exact), exact);
    assert.ok(!/"value":90[,}]/.test(all));
    assert.equal(sched.getHealth().bedNumbers, "exact_internal");
  });
});

describe("reminders", () => {
  const due = (over: object) => reminderDue({ policy: DEFAULT_POLICY, acknowledged: false, cooldownSec: 900, openedMs: 0, lastNotifiedMs: 0, nowMs: 0, unit: "%", value: 92, lastNotifiedValue: 92, ...over });
  it("space out up to four hours", () => {
    const sent: number[] = [];
    let last = 0;
    for (let min = 1; min <= 24 * 60; min++) if (due({ nowMs: min * 60_000, lastNotifiedMs: last })) { sent.push(min); last = min * 60_000; }
    assert.deepEqual(sent, [15, 30, 60, 120, 240, 480, 720, 960, 1200, 1440]);
  });
  it("speak at once when 5 points worse, even after someone acknowledged", () => {
    assert.equal(due({ nowMs: 60_000, value: 96.9 }), null);
    assert.equal(due({ nowMs: 60_000, value: 97, acknowledged: true }), "worse");
    assert.equal(due({ nowMs: 9e7, acknowledged: true }), null);
    assert.equal(due({ nowMs: 60_000, value: 400, unit: "sec" }), null);
  });
});

describe("trial mode", () => {
  it("walks the whole cycle on record, and going live starts afresh", async () => {
    const store = new InMemoryNotifyStore();
    await store.saveRule({ ...RULE, dry_run: true });
    await store.saveRoute(ROUTE);
    const state = { used: 74, min: 0 }, sent: string[] = [];
    const sched = new NotifyScheduler({ store, collector: collector(insight(state)), workerId: "w", adapter: { mode: "mock", send: async (r: { payload: { text: string } }) => { sent.push(r.payload.text); return { kind: "accepted", providerRef: "x" }; } } as never });
    const run = async (from: number, to: number) => { for (let m = from; m <= to; m++) { state.min = m; await sched.runCollectOnce(at(m)); await sched.runWorkerOnce(at(m)); } };
    await run(0, 26);
    const api = new NotifyApiService(store);
    assert.deepEqual((await store.listOutbox()).map((o) => o.state), ["SIMULATED", "SIMULATED"], "opened and one reminder");
    assert.equal(sent.length, 0);
    const strip = (await api.getAlertStrip(ADMIN)) as unknown as { data: { active: unknown[]; trial_count: number } };
    assert.deepEqual([strip.data.active.length, strip.data.trial_count], [0, 1]);
    await store.saveRule(RULE);
    await run(27, 40);
    const incs = await store.listIncidents();
    assert.deepEqual(incs.map((i) => [Boolean(i.trial), i.state]).sort(), [[false, "OPEN"], [true, "RESOLVED"]]);
    assert.equal(sent.length, 1);
  });
});

describe("relay watch", () => {
  it("takes the heartbeat address from the approved send address only", () => {
    assert.equal(relayHeartbeatUrl("http://127.0.0.1:8096/send", { allowLocalHttp: true }), "http://127.0.0.1:8096/heartbeat");
    assert.equal(relayHeartbeatUrl("http://127.0.0.1:8096/other", { allowLocalHttp: true }), null);
    assert.equal(relayHeartbeatUrl("http://127.0.0.1:8096/send", {}), null);
  });
  it("says plainly whether anyone is watching", async (t) => {
    let status = 200, body: unknown = {};
    const relay = http.createServer((_, res) => { res.statusCode = status; res.end(JSON.stringify(body)); });
    await new Promise<void>((r) => relay.listen(0, "127.0.0.1", r));
    t.after(() => { relay.closeAllConnections(); relay.close(); });
    const url = `http://127.0.0.1:${(relay.address() as AddressInfo).port}/heartbeat`;
    const state = { used: 40, min: 0 };
    const store = new InMemoryNotifyStore();
    const sched = new NotifyScheduler({ store, collector: collector(insight(state)), workerId: "w", adapter: new SandboxWebhookAdapter({ store, endpointUrl: url, bearerToken: "t" }), heartbeat: { url, token: "t" } });
    assert.equal(sched.getHealth().relayWatch, "waiting");
    const cases: [number, unknown, string][] = [[200, { watching: true, dry_run: false }, "watching"], [200, { watching: true, dry_run: true }, "watching_trial"], [200, { watching: false }, "not_enabled"], [404, {}, "old_relay"], [401, {}, "refused"], [503, {}, "unreachable"]];
    for (const [i, [s, b, want]] of cases.entries()) {
      status = s; body = b; state.min = i * 2;
      await sched.runCollectOnce(at(i * 2));
      await sched.runWorkerOnce(at(i * 2));
      assert.equal(sched.getHealth().relayWatch, want);
    }
    relay.closeAllConnections(); await new Promise((r) => relay.close(r));
    state.min = 20; await sched.runCollectOnce(at(20)); await sched.runWorkerOnce(at(20));
    assert.equal(sched.getHealth().relayWatch, "unreachable");
  });
});
