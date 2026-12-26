import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { describe, it, type TestContext } from "node:test";
import {
  InMemoryNotifyStore,
  MockProviderAdapter,
  NotifyApiService,
  NotifyScheduler,
  createNotifyHttpServer,
  createTokenResolver,
  type AlertIncident,
  type AlertRule,
} from "../src/index.js";

const KEY = "T_9-".repeat(8);
const HEADERS = { "X-NYFlow-Strip-Key": KEY };
const ADMIN = { "X-Notify-Token": "test-admin" };

async function serve(
  t: TestContext,
  store: InMemoryNotifyStore,
  dashboardStripKey: string | undefined,
  scheduler?: NotifyScheduler,
) {
  const server = createNotifyHttpServer({
    api: new NotifyApiService(store), store, dashboardStripKey, adapterMode: "mock",
    ...(scheduler ? { scheduler } : {}),
    resolveActor: createTokenResolver([
      { token: ADMIN["X-Notify-Token"], actor: { id: "operator", role: "NOTIFY_ADMIN" } },
    ]),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const api = base + "/api/v1/notify";
  const strip = api + "/dashboard-strip";
  const read = async () => {
    const response = await fetch(strip, { headers: HEADERS });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    return (await response.json()) as Record<string, unknown>;
  };
  return { base, api, strip, read };
}

function rule(id: string, changes: Partial<AlertRule> = {}): AlertRule {
  return {
    id, module: "INSIGHT", name: "internal rule name", metric_key: "demo", scope: "internal unit",
    comparator: "GTE", threshold: 90, persistence_sec: 600, recovery_threshold: 85, recovery_sec: 600,
    cooldown_sec: 0, severity: "WARNING", enabled: true, dry_run: false, data_available: true,
    unavailable_reason: null, revision: 1, ...changes,
  };
}

function incident(id: string, changes: Partial<AlertIncident> = {}): AlertIncident {
  return {
    id, rule_id: "INS-002", scope: "unit-" + id, state: "OPEN", severity: "WARNING",
    breach_started_at: null, opened_at: "2026-12-24T12:00:00Z", acknowledged_at: null,
    recovery_started_at: null, resolved_at: null, resolution_reason: "internal note",
    last_valid_observed_at: null, last_notified_at: null, data_stale: false,
    last_notified_value: 87.128, ...changes,
  };
}

describe("read-only Insight dashboard strip", () => {
  it("stays disabled for absent or malformed configuration, even with an admin token", async (t) => {
    for (const key of [undefined, "", KEY.slice(1), KEY.repeat(4) + "a", KEY + "!"]) {
      const { strip } = await serve(t, new InMemoryNotifyStore(), key);
      const response = await fetch(strip, { headers: { ...ADMIN, "X-NYFlow-Strip-Key": key ?? KEY } });
      assert.equal(response.status, 404);
    }
  });

  it("accepts the dedicated header only on GET and grants no console or write access", async (t) => {
    const store = new InMemoryNotifyStore();
    const { api, strip, read } = await serve(t, store, KEY);
    for (const headers of [
      {}, ADMIN, { Authorization: "Bearer " + KEY }, { "X-Notify-Token": KEY },
      { ...ADMIN, "X-NYFlow-Strip-Key": KEY.slice(1) }, { "X-NYFlow-Strip-Key": ADMIN["X-Notify-Token"] },
    ]) {
      const response = await fetch(strip + "?key=" + KEY, { headers });
      assert.equal(response.status, 401);
      assert.equal((await response.text()).includes(KEY), false);
    }
    assert.equal((await fetch(strip, { method: "POST", headers: HEADERS })).status, 405);
    for (const [method, path] of [
      ["GET", "/alert-strip"], ["GET", "/incidents"], ["GET", "/summary"],
      ["POST", "/incidents/demo/ack"], ["PATCH", "/rules/INS-002"], ["POST", "/sending"],
    ] as const) {
      const response = await fetch(api + path, { method, headers: HEADERS });
      assert.equal(response.status, 401);
    }
    assert.equal((await fetch(api + "/incidents", { headers: { Authorization: "Bearer " + KEY } })).status, 401);
    assert.equal((await store.getSendingControl()).paused, false);
    const empty = await read();
    assert.deepEqual(empty.active, []);
    assert.equal(empty.monitoring, "off");
    assert.equal(empty.sending_paused, false);
  });

  it("keeps only active public fields and counts trials separately, with no notes, IDs or exact values", async (t) => {
    const store = new InMemoryNotifyStore();
    await store.saveRule(rule("INS-002"));
    await store.saveRule(rule("JRN-001", { module: "JOURNEY" }));
    await store.saveRule(rule("private-rule-id", { module: "MONITOR" }));
    await store.upsertIncident(incident("a", { data_stale: true, delivery_problem: "no_route" }));
    await store.upsertIncident(incident("b", { rule_id: "JRN-001", state: "ACKNOWLEDGED", delivery_problem: "privacy_blocked" }));
    await store.upsertIncident(incident("c", {
      rule_id: "private-rule-id", severity: "CRITICAL", state: "RECOVERY_PENDING",
      // This database column is text and must not accidentally forward arbitrary values.
      delivery_problem: "internal failure details" as NonNullable<AlertIncident["delivery_problem"]>,
    }));
    await store.upsertIncident(incident("d", { trial: true }));
    await store.upsertIncident(incident("e", { state: "PENDING" }));
    await store.upsertIncident(incident("f", { state: "RESOLVED" }));
    await store.upsertIncident(incident("g", { state: "RESOLVED", trial: true }));
    await store.setSendingControl({ paused: true, reason: "internal reason", changed_by: "operator", changed_at: null });
    const { api, read } = await serve(t, store, KEY);
    const result = await read();
    assert.equal(new Date(String(result.generated_at)).toISOString(), result.generated_at);
    assert.deepEqual(result, {
      active: [
        { rule_id: "INS-002", severity: "WARNING", state: "OPEN", data_stale: true, delivery_problem: "no_route" },
        { rule_id: "JRN-001", severity: "WARNING", state: "ACKNOWLEDGED", data_stale: false, delivery_problem: "privacy_blocked" },
        { rule_id: "OTHER", severity: "CRITICAL", state: "RECOVERY_PENDING", data_stale: false, delivery_problem: null },
      ],
      trial_count: 1, generated_at: result.generated_at, sending_paused: true, degraded: false, monitoring: "live",
    });
    const legacy = await fetch(api + "/alert-strip?module=INSIGHT", { headers: ADMIN });
    const full = (await legacy.json()) as { active: { id: string }[] };
    assert.deepEqual(Object.keys(full).sort(), ["active", "generated_at", "trial_count"]);
    assert.deepEqual(full.active.map((item) => item.id), ["a"]);
  });

  it("distinguishes enabled dry-run and live monitoring, excluding daily, unavailable and disabled rules", async (t) => {
    const store = new InMemoryNotifyStore();
    await store.saveRule(rule("INS-001", { comparator: "SCHEDULE" }));
    await store.saveRule(rule("JRN-002", { data_available: false }));
    await store.saveRule(rule("INS-002", { enabled: false }));
    const { read } = await serve(t, store, KEY);
    assert.equal((await read()).monitoring, "off");
    await store.saveRule(rule("MON-001", { dry_run: true }));
    assert.equal((await read()).monitoring, "trial");
    await store.saveRule(rule("INS-002"));
    assert.equal((await read()).monitoring, "live");
  });

  it("warns before first collection, after three missed intervals or two bad cycles, then recovers", async (t) => {
    const store = new InMemoryNotifyStore();
    let stale = false;
    const scheduler = new NotifyScheduler({
      store, adapter: new MockProviderAdapter(), workerId: "test", collectIntervalMs: 10_000,
      collector: {
        async collect(nowIso) {
          return {
            sourceHealth: stale ? "stale" : "ok", snapshots: [],
            dailyBrief: {
              generatedAtIso: nowIso, opdCumulative: null, erCumulative: null, occupiedBeds: null,
              openBeds: null, fetchedAtLabel: null, qualityStatus: "UNAVAILABLE", missingParts: [],
            },
          };
        },
      },
    });
    const { base, read } = await serve(t, store, KEY, scheduler);
    const health = async () => ((await (await fetch(base + "/health")).json()) as { status: string }).status;
    assert.equal((await read()).degraded, true);
    assert.equal(await health(), "ok");
    await scheduler.runCollectOnce(new Date(Date.now() - 60_000).toISOString());
    assert.equal((await read()).degraded, true);
    assert.equal(await health(), "ok");
    await scheduler.runCollectOnce();
    assert.equal((await read()).degraded, false);
    stale = true;
    await scheduler.runCollectOnce();
    assert.equal((await read()).degraded, false);
    await scheduler.runCollectOnce();
    assert.equal((await read()).degraded, true);
    assert.equal(await health(), "degraded");
    stale = false;
    await scheduler.runCollectOnce();
    assert.equal((await read()).degraded, false);
  });
});
