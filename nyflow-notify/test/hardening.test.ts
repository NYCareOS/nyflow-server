import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  InMemoryNotifyStore,
  MockProviderAdapter,
  NotifyApiService,
  NotifyScheduler,
  SandboxWebhookAdapter,
  emitScheduledReport,
  evaluateDataQuality,
  evaluateRule,
  mapNyflowServerToSnapshots,
  processOutboxBatch,
  type Actor,
  type AlertRule,
  type NotificationRoute,
  type ProviderSendResult,
} from "../src/index.js";

const BASE_TIME = "2026-12-21T03:00:00.000Z"; // 10:00 Asia/Bangkok, outside the Daily Brief window
const ADMIN: Actor = { id: "adm-1", role: "NOTIFY_ADMIN" };
const IT: Actor = { id: "it-1", role: "IT_OPERATOR" };

const at = (min: number) => new Date(Date.parse(BASE_TIME) + min * 60_000).toISOString();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function makeRule(overrides: Partial<AlertRule> = {}): AlertRule {
  return {
    id: "INS-002",
    module: "INSIGHT",
    name: "Bed Occupancy >= 90%",
    metric_key: "bed_occupancy_pct",
    scope: "IPD",
    comparator: "GTE",
    threshold: 90,
    persistence_sec: 600,
    recovery_threshold: 85,
    recovery_sec: 600,
    cooldown_sec: 0,
    severity: "WARNING",
    enabled: true,
    dry_run: false,
    data_available: true,
    unavailable_reason: null,
    revision: 1,
    ...overrides,
  };
}

function makeRoute(overrides: Partial<NotificationRoute> = {}): NotificationRoute {
  return {
    id: "rt-sandbox-ipd",
    channel_id: "ch-mock-sandbox",
    unit: "IPD",
    severity_filter: ["INFO", "WATCH", "WARNING", "CRITICAL"],
    destination_ref: "sandbox:ipd-ops",
    approved_by: "admin-1",
    sandbox: true,
    enabled: true,
    ...overrides,
  };
}

function sample(value: number | null, observedAt: string, nowIso = observedAt) {
  return evaluateDataQuality(
    {
      metric_key: "bed_occupancy_pct",
      scope: "IPD",
      window_start: new Date(Date.parse(observedAt) - 300_000).toISOString(),
      window_end: observedAt,
      observed_at: observedAt,
      value,
      denominator: 90,
      unit: "percent",
      source: "nyflow-insight",
      coverage: 1,
      definition_version: "1.0",
    },
    { nowMs: Date.parse(nowIso), maxAgeSec: 1800 },
  );
}

async function setup(rule: Partial<AlertRule> = {}, routes: readonly NotificationRoute[] = [makeRoute()]) {
  const store = new InMemoryNotifyStore();
  await store.saveRule(makeRule(rule));
  for (const r of routes) await store.saveRoute(r);
  /** A sample read by the source at `observedMin`, evaluated by us at `nowMin`. */
  const feed = async (value: number | null, observedMin: number, nowMin = observedMin) => {
    await evaluateRule({
      store,
      ruleId: "INS-002",
      snapshot: sample(value, at(observedMin), at(nowMin)),
      nowIso: at(nowMin),
    });
    return store.getActiveIncident("INS-002", "IPD");
  };
  return { store, feed, api: new NotifyApiService(store) };
}

/** One message waiting in the queue. */
async function setupQueued(rule: Partial<AlertRule> = {}, routes?: readonly NotificationRoute[]) {
  const s = await setup({ persistence_sec: 0, ...rule }, routes);
  await s.feed(95, 0);
  return s;
}

const onlyOutbox = async (store: InMemoryNotifyStore) => {
  const rows = await store.listOutbox();
  assert.equal(rows.length, 1);
  return rows[0]!;
};

describe("NT-01 Samples and time", () => {
  it("does not open an incident from one sample read again and again", async () => {
    const { store, feed } = await setup();
    for (const now of [0, 5, 10, 15, 20]) await feed(95, 0, now);
    assert.equal((await store.getActiveIncident("INS-002", "IPD"))?.state, "PENDING");
    assert.equal((await store.listEvents()).length, 0);

    // A new sample 10 minutes later is real evidence.
    assert.equal((await feed(95, 10, 21))?.state, "OPEN");
  });

  it("does not close an incident from one sample read again and again", async () => {
    const { store, feed } = await setup({ persistence_sec: 0 });
    await feed(95, 0);
    for (const now of [5, 10, 15, 20, 25]) await feed(80, 5, now);
    assert.equal((await store.getActiveIncident("INS-002", "IPD"))?.state, "RECOVERY_PENDING");

    await feed(80, 15, 26);
    assert.equal(await store.getActiveIncident("INS-002", "IPD"), null);
  });

  it("ignores a sample older than the newest one already used", async () => {
    const { feed } = await setup({ persistence_sec: 0, recovery_sec: 0 });
    await feed(95, 10);
    assert.equal((await feed(50, 5, 11))?.state, "OPEN");
  });

  it("does not close across a hole in the data, whether the samples were missing or bad", async () => {
    for (const hole of ["silent", "unavailable"] as const) {
      const { store, feed } = await setup({ persistence_sec: 0 });
      await feed(95, 0);
      await feed(80, 5);
      if (hole === "unavailable") await feed(null, 8);
      const afterHole = await feed(80, hole === "silent" ? 60 : 16);
      assert.equal(afterHole?.state, "RECOVERY_PENDING", hole);

      const next = hole === "silent" ? 60 : 16;
      await feed(80, next + 10);
      assert.equal(await store.getActiveIncident("INS-002", "IPD"), null, `${hole}: closes after a full unbroken stretch`);
    }
  });

  it("still opens the monitor incident while HiWin data is stale, and marks the bed incident stale", async () => {
    const { store, feed } = await setup({ persistence_sec: 0 });
    await store.saveRoute(makeRoute({ id: "rt-infra", unit: "INFRA", destination_ref: "sandbox:it-ops" }));
    await store.saveRule(
      makeRule({
        id: "MON-001",
        module: "MONITOR",
        name: "Data source",
        metric_key: "device_heartbeat_age_sec",
        scope: "INFRA",
        threshold: 90,
        persistence_sec: 60,
        recovery_threshold: 30,
        recovery_sec: 60,
      }),
    );
    await feed(95, 0);
    const scheduler = new NotifyScheduler({
      store,
      adapter: new MockProviderAdapter(),
      workerId: "w1",
      collector: {
        // The source keeps answering with the same reading from 10:00.
        collect: async (nowIso) =>
          mapNyflowServerToSnapshots({
            nowIso,
            health: { web: "ok", data: "stale", fetchedAt: "2026-12-21 10:00" },
            data: {
              status: { fetchedAt: "2026-12-21 10:00", stale: true },
              today: { clin: [], ward: { used: 85, rows: [["W1", 85, 90, 0, 0]] }, missing: [], balanced: true },
            },
          }),
      },
    });
    for (const min of [31, 32, 33]) await scheduler.runCollectOnce(at(min));

    assert.equal((await store.getActiveIncident("MON-001", "INFRA"))?.state, "OPEN");
    const bed = await store.getActiveIncident("INS-002", "IPD");
    assert.equal(bed?.state, "OPEN");
    assert.equal(bed?.data_stale, true);
  });

  it("marks incidents stale when the source gives nothing at all", async () => {
    const { store, feed } = await setup({ persistence_sec: 0 });
    await feed(95, 0);
    const scheduler = new NotifyScheduler({
      store,
      adapter: new MockProviderAdapter(),
      workerId: "w1",
      collector: {
        collect: async () => {
          throw new Error("source_down");
        },
      },
    });
    await scheduler.runCollectOnce(at(5));
    const bed = await store.getActiveIncident("INS-002", "IPD");
    assert.equal(bed?.state, "OPEN");
    assert.equal(bed?.data_stale, true);
  });
});

describe("NT-02 Incident changes", () => {
  /** Real databases answer after a delay; this opens the window in which two changes can cross. */
  class SlowReadStore extends InMemoryNotifyStore {
    override async getIncidentById(id: string) {
      const inc = await super.getIncidentById(id);
      await sleep(5);
      return inc;
    }
  }

  it("an ACK that crosses with recovery never reopens the closed incident", async () => {
    const store = new SlowReadStore();
    await store.saveRoute(makeRoute());
    await store.saveRule(makeRule({ persistence_sec: 0, recovery_sec: 0 }));
    const evaluate = (value: number, min: number) =>
      evaluateRule({ store, ruleId: "INS-002", snapshot: sample(value, at(min)), nowIso: at(min) });
    await evaluate(95, 0);
    const id = (await store.listIncidents())[0]!.id;

    const [ack] = await Promise.all([
      new NotifyApiService(store).acknowledgeIncident({ actor: ADMIN, incidentId: id, actionNote: "รับทราบ", nowIso: at(1) }),
      evaluate(50, 1),
    ]);
    assert.equal((await store.getIncidentById(id))?.state, "RESOLVED");
    assert.equal(ack.status, 409);
  });

  it("one schedule period gives one incident and one event, also when run at the same time", async () => {
    const { store } = await setup({ id: "INS-001", scope: "HOSPITAL", comparator: "SCHEDULE", threshold: null, severity: "INFO" }, [
      makeRoute({ id: "rt-hosp", unit: "HOSPITAL" }),
    ]);
    const emit = () =>
      emitScheduledReport({ store, ruleId: "INS-001", localPeriodKey: "2026-12-21", text: "สรุปเช้า", nowIso: BASE_TIME });
    await Promise.all(Array.from({ length: 10 }, emit));
    await emit();
    assert.equal((await store.listIncidents()).length, 1);
    assert.equal((await store.listEvents()).length, 1);
    assert.equal((await store.listOutbox()).length, 1);
  });

  it("refuses a recovery threshold on the wrong side, for both directions", async () => {
    for (const [comparator, threshold, wrong, right] of [
      ["GTE", 90, 95, 85],
      ["LTE", 10, 5, 15],
    ] as const) {
      const { api, store } = await setup({ comparator, threshold, recovery_threshold: threshold });
      const patch = (recovery_threshold: number) =>
        api.updateRule({ actor: ADMIN, ruleId: "INS-002", expectedRevision: 1, patch: { recovery_threshold }, nowIso: BASE_TIME });
      const bad = await patch(wrong);
      assert.equal(bad.status, 400, comparator);
      assert.equal((await store.getRule("INS-002"))?.revision, 1);
      assert.equal((await patch(right)).status, 200, comparator);
    }
  });

  it("does not start a second collect round while one is running", async () => {
    const { store } = await setup();
    let running = 0;
    let most = 0;
    const scheduler = new NotifyScheduler({
      store,
      adapter: new MockProviderAdapter(),
      workerId: "w1",
      collector: {
        collect: async (nowIso) => {
          most = Math.max(most, ++running);
          await sleep(10);
          running -= 1;
          return mapNyflowServerToSnapshots({ nowIso, health: null, data: null });
        },
      },
    });
    await Promise.all([1, 2, 3].map((m) => scheduler.runCollectOnce(at(m))));
    assert.equal(most, 1);
  });
});

describe("NT-03 Delivery", () => {
  it("20 slow sends that outlast the lease reach the provider once each, with two workers", async () => {
    const { store } = await setupQueued({}, Array.from({ length: 20 }, (_, i) => makeRoute({ id: `rt-${i}` })));
    const received: string[] = [];
    const adapter = new MockProviderAdapter(async ({ idempotencyKey }) => {
      received.push(idempotencyKey);
      await sleep(25);
      return { kind: "accepted", providerRef: "ref" };
    });
    const t0 = Date.now();
    const work = (workerId: string) =>
      processOutboxBatch({ store, adapter, workerId, leaseSec: 0.2 }, new Date(Date.parse(BASE_TIME) + Date.now() - t0).toISOString());
    // 20 x 25 ms = 500 ms, and the lease is 200 ms: worker 2 arrives after the first lease would be over.
    await Promise.all([work("w1"), sleep(260).then(() => work("w2"))]);

    assert.equal(received.length, 20);
    assert.equal(new Set(received).size, 20);
    assert.ok((await store.listOutbox()).every((o) => o.state === "ACCEPTED_BY_PROVIDER"));
  });

  it("a worker that lost its lease cannot write its result, and nobody sends the message again", async () => {
    const { store } = await setupQueued();
    let answer!: (r: ProviderSendResult) => void;
    let started!: () => void;
    const sending = new Promise<void>((resolve) => (started = resolve));
    const slow = processOutboxBatch(
      {
        store,
        workerId: "w-old",
        leaseSec: 30,
        adapter: new MockProviderAdapter(() => {
          started();
          return new Promise<ProviderSendResult>((resolve) => (answer = resolve));
        }),
      },
      BASE_TIME,
    );
    await sending;

    const other = new MockProviderAdapter();
    await processOutboxBatch({ store, adapter: other, workerId: "w-new" }, at(5));
    assert.equal(other.sent.length, 0);
    assert.equal((await onlyOutbox(store)).state, "UNKNOWN");

    answer({ kind: "accepted", providerRef: "late" });
    await slow;
    assert.equal((await onlyOutbox(store)).state, "UNKNOWN");
    assert.deepEqual((await store.listNotificationLogs()).map((l) => l.outcome), ["UNKNOWN"]);
  });

  const viaHttp = async (fetchImpl: typeof fetch, route: Partial<NotificationRoute> = {}, timeoutMs = 1_000) => {
    const s = await setupQueued({}, [makeRoute(route)]);
    let calls = 0;
    const adapter = new SandboxWebhookAdapter({
      store: s.store,
      endpointUrl: "https://relay.example.invalid/send",
      timeoutMs,
      fetchImpl: async (...a: Parameters<typeof fetch>) => {
        calls += 1;
        return fetchImpl(...a);
      },
    });
    const tick = (min: number) => processOutboxBatch({ store: s.store, adapter, workerId: "w1" }, at(min));
    return { ...s, tick, calls: () => calls };
  };

  it("a timeout becomes UNKNOWN, is not resent by itself, and resending needs a person and a new key", async () => {
    const s = await viaHttp(
      (_url, init) => new Promise((_, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason as Error))),
      {},
      20,
    );
    // The timeout timer alone does not keep Node running.
    const keepAlive = setInterval(() => {}, 1_000);
    try {
      await s.tick(0);
    } finally {
      clearInterval(keepAlive);
    }
    const before = await onlyOutbox(s.store);
    assert.equal(before.state, "UNKNOWN");
    for (const min of [10, 60, 1440]) await s.tick(min);
    assert.equal(s.calls(), 1);

    assert.equal((await s.api.retryDelivery({ actor: IT, outboxId: before.id, nowIso: at(1441) })).status, 409);
    const redo = await s.api.reconcileDelivery({ actor: IT, outboxId: before.id, delivered: false, reason: "ดูในกลุ่มแล้วไม่มี", nowIso: at(1441) });
    assert.equal(redo.status, 200);
    const after = await onlyOutbox(s.store);
    assert.equal(after.state, "RETRY_WAIT");
    assert.notEqual(after.idempotency_key, before.idempotency_key);
  });

  it("a 2xx without a reference is not counted as delivered", async () => {
    for (const body of ["<html>login</html>", "{}", JSON.stringify({ status: "ok" })]) {
      const s = await viaHttp(async () => new Response(body, { status: 200 }));
      await s.tick(0);
      assert.equal((await onlyOutbox(s.store)).state, "UNKNOWN", body);
    }
    const ok = await viaHttp(async () => Response.json({ id: "relay-1" }));
    await ok.tick(0);
    assert.equal((await onlyOutbox(ok.store)).state, "ACCEPTED_BY_PROVIDER");
  });

  it("a relay in dry-run mode shows as simulated, not as sent", async () => {
    const s = await viaHttp(async () => Response.json({ id: "dry-1", dry_run: true }));
    await s.tick(0);
    assert.equal((await onlyOutbox(s.store)).state, "SIMULATED");
  });

  it("the sandbox sender never contacts a real destination", async () => {
    for (const route of [{ sandbox: false }, { destination_ref: "ipd-ops" }, { destination_ref: "prod:sandbox" }]) {
      const s = await viaHttp(async () => Response.json({ id: "x" }), route);
      await s.tick(0);
      assert.equal(s.calls(), 0, JSON.stringify(route));
      assert.equal((await onlyOutbox(s.store)).state, "DEAD_LETTER");
    }
  });
});

describe("NT-04 Kill switch, routes and content", () => {
  it("holds messages while sending is off and sends them after it is on again", async () => {
    const { store, api } = await setupQueued();
    const adapter = new MockProviderAdapter();
    const tick = (min: number) => processOutboxBatch({ store, adapter, workerId: "w1" }, at(min));

    assert.equal((await api.setSending({ actor: ADMIN, paused: true, reason: "ทดสอบ", nowIso: at(1) })).status, 200);
    await tick(2);
    assert.equal(adapter.sent.length, 0);
    const held = await onlyOutbox(store);
    assert.equal(held.state, "PENDING");
    assert.equal(held.hold_reason, "sending_paused");

    await api.setSending({ actor: ADMIN, paused: false, reason: "ทดสอบเสร็จ", nowIso: at(3) });
    await tick(4);
    assert.equal(adapter.sent.length, 1);
    assert.deepEqual((await store.listAuditLogs()).map((a) => a.action), ["sending.pause", "sending.resume"]);
  });

  it("stops in the middle of a batch when sending is turned off", async () => {
    const { store, api } = await setupQueued({}, [makeRoute({ id: "rt-1" }), makeRoute({ id: "rt-2" }), makeRoute({ id: "rt-3" })]);
    let sent = 0;
    const adapter = new MockProviderAdapter(async () => {
      sent += 1;
      await api.setSending({ actor: ADMIN, paused: true, reason: "หยุดด่วน", nowIso: at(1) });
      return { kind: "accepted", providerRef: "ref" };
    });
    await processOutboxBatch({ store, adapter, workerId: "w1" }, BASE_TIME);
    assert.equal(sent, 1);
  });

  it("holds messages of a rule or route that was turned off after they were queued", async () => {
    for (const off of ["rule", "route"] as const) {
      const { store } = await setupQueued();
      if (off === "rule") await store.saveRule(makeRule({ enabled: false }));
      else await store.saveRoute(makeRoute({ enabled: false }));
      const adapter = new MockProviderAdapter();
      await processOutboxBatch({ store, adapter, workerId: "w1" }, at(1));
      assert.equal(adapter.sent.length, 0, off);
      assert.equal((await onlyOutbox(store)).state, "PENDING", off);
    }
  });

  it("an alert with nowhere to go stays visible and says so", async () => {
    const { store, feed, api } = await setup({ persistence_sec: 0 }, []);
    const inc = await feed(95, 0);
    assert.equal(inc?.state, "OPEN");
    assert.equal(inc?.delivery_problem, "no_route");
    assert.equal((await store.listOutbox()).length, 0);
    const strip = await api.getAlertStrip(ADMIN);
    assert.equal(strip.status === 200 && strip.data.active[0]?.delivery_problem, "no_route");
  });

  it("patient identifiers never leave, and the incident still opens without the message", async () => {
    const { store, feed } = await setup({ persistence_sec: 0, name: "เตียง HN: 0012345" });
    const inc = await feed(95, 0);
    assert.equal(inc?.state, "OPEN");
    assert.equal(inc?.delivery_problem, "privacy_blocked");
    assert.equal((await store.listOutbox()).length, 0);
  });

  it("the body that leaves holds only the agreed fields", async () => {
    const { store } = await setupQueued();
    const bodies: Record<string, unknown>[] = [];
    const adapter = new SandboxWebhookAdapter({
      store,
      endpointUrl: "https://relay.example.invalid/send",
      fetchImpl: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return Response.json({ id: "relay-1" });
      },
    });
    await processOutboxBatch({ store, adapter, workerId: "w1" }, BASE_TIME);
    assert.equal(bodies.length, 1);
    assert.deepEqual(Object.keys(bodies[0]!).sort(), [
      "destination_ref", "event_type", "flex", "idempotency_key", "incident_id", "module", "route_id", "severity", "text",
    ]);
    assert.doesNotMatch(JSON.stringify(bodies[0]), /\b(HN|VN|CID)\b|\d{13}/i);
  });
});
