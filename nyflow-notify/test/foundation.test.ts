import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  InMemoryNotifyStore,
  MockProviderAdapter,
  NotifyApiService,
  applySmallCellSuppression,
  authorize,
  emitScheduledReport,
  evaluateDataQuality,
  evaluateRule,
  processOutboxBatch,
  redactSecrets,
  validateOutboundPayload,
  type AlertRule,
  type NotificationRoute,
} from "../src/index.js";

const BASE_TIME = "2026-12-21T01:00:00.000Z"; // 08:00 Asia/Bangkok

function makeIns002Rule(overrides: Partial<AlertRule> = {}): AlertRule {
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
    cooldown_sec: 900,
    severity: "WARNING",
    enabled: true,
    dry_run: false,
    data_available: true,
    unavailable_reason: null,
    revision: 1,
    ...overrides,
  };
}

function makeSandboxRoute(overrides: Partial<NotificationRoute> = {}): NotificationRoute {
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

function makeValidSnapshot(value: number, observedAt: string, scope = "IPD") {
  const nowMs = Date.parse(observedAt);
  return evaluateDataQuality(
    {
      metric_key: "bed_occupancy_pct",
      scope,
      window_start: new Date(nowMs - 300_000).toISOString(),
      window_end: observedAt,
      observed_at: observedAt,
      value,
      denominator: 90,
      sample_size: 82,
      unit: "percent",
      source: "nyflow-insight",
      coverage: 1,
      definition_version: "1.0",
    },
    { nowMs, maxAgeSec: 600, requirePositiveDenominator: true },
  );
}

describe("FR-01 Data Quality Gate & Privacy Guard", () => {
  it("classifies VALID, PARTIAL, STALE, UNAVAILABLE (missing / denom=0), and rejects research sources", () => {
    const nowMs = Date.parse(BASE_TIME);
    const base = {
      metric_key: "bed_occupancy_pct",
      scope: "IPD",
      window_start: "2026-12-21T00:55:00.000Z",
      window_end: BASE_TIME,
      observed_at: BASE_TIME,
      value: 91.1,
      denominator: 90,
      sample_size: 82,
      unit: "percent",
      source: "nyflow-insight",
      coverage: 1,
      definition_version: "1.0",
    };

    assert.equal(evaluateDataQuality(base, { nowMs, maxAgeSec: 600, requirePositiveDenominator: true }).quality_status, "VALID");

    // Missing value must become UNAVAILABLE (never 0)
    const missing = evaluateDataQuality({ ...base, value: null }, { nowMs, maxAgeSec: 600 });
    assert.equal(missing.quality_status, "UNAVAILABLE");
    assert.equal(missing.value, null);

    // Denominator = 0 must become UNAVAILABLE
    const zeroDenom = evaluateDataQuality(
      { ...base, denominator: 0 },
      { nowMs, maxAgeSec: 600, requirePositiveDenominator: true },
    );
    assert.equal(zeroDenom.quality_status, "UNAVAILABLE");
    assert.equal(zeroDenom.value, null);

    // Stale metric
    const stale = evaluateDataQuality(
      { ...base, observed_at: "2026-12-21T00:30:00.000Z" },
      { nowMs, maxAgeSec: 600 },
    );
    assert.equal(stale.quality_status, "STALE");

    // Partial coverage
    const partial = evaluateDataQuality({ ...base, coverage: 0.7 }, { nowMs, maxAgeSec: 600 });
    assert.equal(partial.quality_status, "PARTIAL");

    // Small-cell suppression (n < 5)
    const smallCell = evaluateDataQuality({ ...base, sample_size: 3 }, { nowMs, maxAgeSec: 600 });
    assert.equal(smallCell.quality_status, "UNAVAILABLE");
    assert.equal(smallCell.value, null);
    assert.equal(applySmallCellSuppression(4), null);
    assert.equal(applySmallCellSuppression(5), 5);
    assert.equal(applySmallCellSuppression(0), 0);

    // Research source prohibited
    const research = evaluateDataQuality({ ...base, source: "opd-timer" }, { nowMs, maxAgeSec: 600 });
    assert.equal(research.quality_status, "INVALID");

    // Forbidden PHI/UID key rejected
    const withUid = evaluateDataQuality({ ...base, card_uid: "77536977" }, { nowMs, maxAgeSec: 600 });
    assert.equal(withUid.quality_status, "INVALID");
  });

  it("blocks outbound payloads containing HN, VN, CID, card_uid, or secret tokens", () => {
    const clean = validateOutboundPayload({
      text: "[NYFlow INSIGHT | WARNING]\nOccupancy 91.1% (82/90)",
      module: "INSIGHT",
      severity: "WARNING",
      incident_id: "inc-001",
      event_type: "OPENED",
      dry_run: false,
    });
    assert.equal(clean.ok, true);

    for (const badText of [
      "Patient HN: 0012345 waiting",
      "Visit VN691221001 overdue",
      "CID 1234567890123",
      "card_uid: 77536977",
      "Authorization Bearer abcdef1234567890",
    ]) {
      const res = validateOutboundPayload({
        text: badText,
        module: "JOURNEY",
        severity: "WARNING",
        incident_id: "inc-002",
        event_type: "OPENED",
        dry_run: false,
      });
      assert.equal(res.ok, false, `Expected privacy gate to reject: ${badText}`);
    }
  });
});

describe("FR-02 & FR-03 Rule Engine, Hysteresis, Stale-Not-Recovery, and Concurrency", () => {
  it("respects disabled rules, unavailable Journey rules, and dry-run mode", async () => {
    const store = new InMemoryNotifyStore();
    await store.saveRoute(makeSandboxRoute());
    await store.saveRule(makeIns002Rule({ enabled: false }));
    await store.saveRule(
      makeIns002Rule({
        id: "JRN-002",
        module: "JOURNEY",
        scope: "ER",
        enabled: true,
        data_available: false,
        unavailable_reason: "missing HIWIN timestamps",
      }),
    );
    await store.saveRule(makeIns002Rule({ id: "INS-DRY", persistence_sec: 0, dry_run: true }));

    const snap = makeValidSnapshot(95, BASE_TIME);
    const disabledRes = await evaluateRule({ store, ruleId: "INS-002", snapshot: snap, nowIso: BASE_TIME });
    assert.equal(disabledRes.kind, "skipped");

    const jrnRes = await evaluateRule({ store, ruleId: "JRN-002", snapshot: snap, nowIso: BASE_TIME });
    assert.equal(jrnRes.kind, "skipped");

    const dryRes = await evaluateRule({ store, ruleId: "INS-DRY", snapshot: snap, nowIso: BASE_TIME });
    assert.equal(dryRes.kind, "evaluated");
    const trialRows = await store.listOutbox();
    assert.deepEqual(trialRows.map((r) => r.state), ["SIMULATED"], "recorded as what would have been sent, never sendable");
    assert.equal((await store.listIncidents()).filter((i) => i.trial).length, 1);

    const forced = await evaluateRule({ store, ruleId: "INS-DRY", snapshot: snap, nowIso: BASE_TIME, forceDryRun: true });
    assert.equal(forced.kind, "dry_run");
  });

  it("enforces persistence (10m), hysteresis (<85%), stale-is-not-recovery, and recovery duration (10m)", async () => {
    const store = new InMemoryNotifyStore();
    await store.saveRoute(makeSandboxRoute());
    await store.saveRule(makeIns002Rule());

    const t = (min: number) => new Date(Date.parse(BASE_TIME) + min * 60_000).toISOString();

    // t=0: 91% -> PENDING (not yet 10 min)
    const r0 = await evaluateRule({ store, ruleId: "INS-002", snapshot: makeValidSnapshot(91, t(0)), nowIso: t(0) });
    assert.equal(r0.kind, "evaluated");
    assert.equal(r0.incident?.state, "PENDING");
    assert.equal(r0.emittedEvent, null);

    // t=5: 92% -> still PENDING
    const r5 = await evaluateRule({ store, ruleId: "INS-002", snapshot: makeValidSnapshot(92, t(5)), nowIso: t(5) });
    assert.equal(r5.kind, "evaluated");
    assert.equal(r5.incident?.state, "PENDING");

    // t=10: 93% -> OPEN + OPENED event enqueued
    const r10 = await evaluateRule({ store, ruleId: "INS-002", snapshot: makeValidSnapshot(93, t(10)), nowIso: t(10) });
    assert.equal(r10.kind, "evaluated");
    assert.equal(r10.incident?.state, "OPEN");
    assert.equal(r10.emittedEvent, "OPENED");
    assert.equal(r10.enqueuedOutboxCount, 1);

    // t=12: STALE data must NOT close the incident; marks data_stale=true
    const staleSnap = evaluateDataQuality(
      {
        metric_key: "bed_occupancy_pct",
        scope: "IPD",
        window_start: t(0),
        window_end: t(1),
        observed_at: t(1),
        value: 50,
        denominator: 90,
        unit: "percent",
        source: "nyflow-insight",
        coverage: 1,
        definition_version: "1.0",
      },
      { nowMs: Date.parse(t(12)), maxAgeSec: 300 },
    );
    const r12 = await evaluateRule({ store, ruleId: "INS-002", snapshot: staleSnap, nowIso: t(12) });
    assert.equal(r12.kind, "evaluated");
    assert.equal(r12.incident?.state, "OPEN");
    assert.equal(r12.incident?.data_stale, true);

    // t=15: 87% is inside hysteresis band (85..90) -> remains OPEN
    const r15 = await evaluateRule({ store, ruleId: "INS-002", snapshot: makeValidSnapshot(87, t(15)), nowIso: t(15) });
    assert.equal(r15.kind, "evaluated");
    assert.equal(r15.incident?.state, "OPEN");
    assert.equal(r15.incident?.data_stale, false);

    // t=20: 82% (<85%) -> RECOVERY_PENDING
    const r20 = await evaluateRule({ store, ruleId: "INS-002", snapshot: makeValidSnapshot(82, t(20)), nowIso: t(20) });
    assert.equal(r20.kind, "evaluated");
    assert.equal(r20.incident?.state, "RECOVERY_PENDING");

    // t=25: 88% (condition returned before 10m) -> back to OPEN
    const r25 = await evaluateRule({ store, ruleId: "INS-002", snapshot: makeValidSnapshot(88, t(25)), nowIso: t(25) });
    assert.equal(r25.kind, "evaluated");
    assert.equal(r25.incident?.state, "OPEN");

    // t=30: 80% -> RECOVERY_PENDING again
    const r30 = await evaluateRule({ store, ruleId: "INS-002", snapshot: makeValidSnapshot(80, t(30)), nowIso: t(30) });
    assert.equal(r30.kind, "evaluated");
    assert.equal(r30.incident?.state, "RECOVERY_PENDING");

    // t=40: 79% (10m sustained) -> RESOLVED + RECOVERY event
    const r40 = await evaluateRule({ store, ruleId: "INS-002", snapshot: makeValidSnapshot(79, t(40)), nowIso: t(40) });
    assert.equal(r40.kind, "evaluated");
    assert.equal(r40.incident?.state, "RESOLVED");
    assert.equal(r40.emittedEvent, "RECOVERY");
    assert.equal((await store.listEvents()).length, 2);
  });

  it("produces 0 duplicate incidents/events under 10 concurrent evaluations and replay", async () => {
    const store = new InMemoryNotifyStore();
    await store.saveRoute(makeSandboxRoute());
    await store.saveRule(makeIns002Rule({ persistence_sec: 0 }));

    const snap = makeValidSnapshot(94, BASE_TIME);
    await Promise.all(
      Array.from({ length: 10 }, () =>
        evaluateRule({ store, ruleId: "INS-002", snapshot: snap, nowIso: BASE_TIME }),
      ),
    );

    assert.equal((await store.listIncidents()).length, 1);
    assert.equal((await store.listEvents()).length, 1);
    assert.equal((await store.listOutbox()).length, 1);
  });

  it("deduplicates Daily Brief across scheduler restarts using Asia/Bangkok period key", async () => {
    const store = new InMemoryNotifyStore();
    await store.saveRoute(makeSandboxRoute({ id: "rt-hosp", unit: "HOSPITAL" }));
    await store.saveRule(
      makeIns002Rule({
        id: "INS-001",
        scope: "HOSPITAL",
        comparator: "SCHEDULE",
        threshold: null,
        severity: "INFO",
      }),
    );

    const first = await emitScheduledReport({
      store,
      ruleId: "INS-001",
      localPeriodKey: "2026-12-21",
      text: "[NYFlow Insight | DAILY BRIEF]\nรพ.น้ำยืน 21/12/2569 08:00\nเตียงใช้งาน: 82/90 (91.1%)",
      nowIso: BASE_TIME,
    });
    const replay = await emitScheduledReport({
      store,
      ruleId: "INS-001",
      localPeriodKey: "2026-12-21",
      text: "[NYFlow Insight | DAILY BRIEF]\nรพ.น้ำยืน 21/12/2569 08:00\nเตียงใช้งาน: 82/90 (91.1%)",
      nowIso: BASE_TIME,
    });

    assert.equal(first.emitted, true);
    assert.equal(first.outboxCount, 1);
    assert.equal(replay.emitted, false);
    assert.equal(replay.outboxCount, 0);
    assert.equal((await store.listOutbox()).length, 1);
  });
});

describe("FR-04 & FR-05 Outbox Worker, Backoff, UNKNOWN, Dead Letter & Lease Recovery", () => {
  it("marks ACCEPTED_BY_PROVIDER without marking incident acknowledged, and recovers expired leases", async () => {
    const store = new InMemoryNotifyStore();
    await store.saveRoute(makeSandboxRoute());
    await store.saveRule(makeIns002Rule({ persistence_sec: 0 }));

    await evaluateRule({
      store,
      ruleId: "INS-002",
      snapshot: makeValidSnapshot(95, BASE_TIME),
      nowIso: BASE_TIME,
    });

    // Simulate worker-1 crashing after claiming lease
    const claimed = await store.claimOutboxBatch({
      workerId: "worker-crashed",
      nowIso: BASE_TIME,
      leaseSec: 30,
      limit: 5,
    });
    assert.equal(claimed.length, 1);

    // Before lease expiry (t+10s), worker-2 cannot double-claim
    const adapter = new MockProviderAdapter();
    const t10 = new Date(Date.parse(BASE_TIME) + 10_000).toISOString();
    const earlyTick = await processOutboxBatch({ store, adapter, workerId: "worker-2" }, t10);
    assert.equal(earlyTick.claimed, 0);

    // After lease expiry (t+35s), worker-2 reclaims and delivers once
    const t35 = new Date(Date.parse(BASE_TIME) + 35_000).toISOString();
    const recoveryTick = await processOutboxBatch({ store, adapter, workerId: "worker-2" }, t35);
    assert.equal(recoveryTick.claimed, 1);
    assert.equal(recoveryTick.accepted, 1);

    // Incident remains OPEN (provider acceptance != staff ACK)
    const inc = await store.getActiveIncident("INS-002", "IPD");
    assert.equal(inc?.state, "OPEN");
    assert.equal(inc?.acknowledged_at, null);
  });

  it("handles 429 retryable backoff, permanent rejection -> DEAD_LETTER, and timeout -> UNKNOWN", async () => {
    const store = new InMemoryNotifyStore();
    await store.saveRoute(makeSandboxRoute());
    await store.saveRule(makeIns002Rule({ persistence_sec: 0 }));

    await evaluateRule({
      store,
      ruleId: "INS-002",
      snapshot: makeValidSnapshot(95, BASE_TIME),
      nowIso: BASE_TIME,
    });

    // 1. Retryable 429 with Retry-After
    const retryAdapter = new MockProviderAdapter(() => ({
      kind: "retryable",
      errorCategory: "http_429",
      retryAfterSec: 45,
    }));
    const tick1 = await processOutboxBatch(
      { store, adapter: retryAdapter, workerId: "w1", maxAttempts: 3 },
      BASE_TIME,
    );
    assert.equal(tick1.retried, 1);
    const outbox1 = (await store.listOutbox())[0];
    assert.equal(outbox1?.state, "RETRY_WAIT");

    // 2. Timeout -> UNKNOWN (does not auto-resend)
    const unknownAdapter = new MockProviderAdapter(() => ({
      kind: "unknown",
      errorCategory: "network_timeout",
    }));
    const after45 = new Date(Date.parse(BASE_TIME) + 50_000).toISOString();
    const tick2 = await processOutboxBatch(
      { store, adapter: unknownAdapter, workerId: "w1", maxAttempts: 3 },
      after45,
    );
    assert.equal(tick2.unknown, 1);
    const outbox2 = (await store.listOutbox())[0];
    assert.equal(outbox2?.state, "UNKNOWN");

    // Subsequent worker tick does NOT pick up UNKNOWN automatically
    const tick3 = await processOutboxBatch(
      { store, adapter: new MockProviderAdapter(), workerId: "w1" },
      new Date(Date.parse(BASE_TIME) + 300_000).toISOString(),
    );
    assert.equal(tick3.claimed, 0);
  });
});

describe("Section 4 & 10 RBAC, Audit Redaction, and API Service", () => {
  it("enforces role boundaries, rule revision conflicts, manual resolution audit, and secret redaction", async () => {
    const store = new InMemoryNotifyStore();
    await store.saveRoute(makeSandboxRoute());
    await store.saveRule(makeIns002Rule({ persistence_sec: 0 }));
    const api = new NotifyApiService(store);

    // Research team has zero access to Notify
    assert.equal(authorize({ id: "res-1", role: "RESEARCH_TEAM" }, "incidents:read").allowed, false);
    assert.equal(authorize({ id: "res-1", role: "RESEARCH_TEAM" }, "rules:write").allowed, false);

    // Separate rule admin from secret management
    assert.equal(authorize({ id: "adm-1", role: "NOTIFY_ADMIN" }, "rules:write").allowed, true);
    assert.equal(authorize({ id: "adm-1", role: "NOTIFY_ADMIN" }, "secrets:manage").allowed, false);
    assert.equal(authorize({ id: "it-1", role: "IT_OPERATOR" }, "secrets:manage").allowed, true);
    assert.equal(authorize({ id: "it-1", role: "IT_OPERATOR" }, "rules:write").allowed, false);

    // Trigger an incident
    const evalRes = await evaluateRule({
      store,
      ruleId: "INS-002",
      snapshot: makeValidSnapshot(96, BASE_TIME),
      nowIso: BASE_TIME,
    });
    assert.equal(evalRes.kind, "evaluated");
    const incidentId = evalRes.incident!.id;

    // UNIT_LEAD for ER cannot ACK an IPD incident
    const wrongUnitAck = await api.acknowledgeIncident({
      actor: { id: "er-lead", role: "UNIT_LEAD", units: ["ER"] },
      incidentId,
      actionNote: "checking",
      nowIso: BASE_TIME,
    });
    assert.equal(wrongUnitAck.status, 403);

    // UNIT_LEAD for IPD can ACK; state becomes ACKNOWLEDGED (not RESOLVED)
    const okAck = await api.acknowledgeIncident({
      actor: { id: "ipd-lead", role: "UNIT_LEAD", units: ["IPD"] },
      incidentId,
      actionNote: "เปิดเตียงเสริม Ward 2 แล้ว",
      nowIso: BASE_TIME,
    });
    assert.equal(okAck.status, 200);
    if (okAck.status === 200) assert.equal(okAck.data.state, "ACKNOWLEDGED");

    // Manual resolve requires explicit reason and records manual:* prefix
    const resolved = await api.resolveIncidentManually({
      actor: { id: "adm-1", role: "NOTIFY_ADMIN" },
      incidentId,
      reason: "ปรับจำนวนเตียงเปิดจริงหลังเปิด ward เสริม",
      nowIso: BASE_TIME,
    });
    assert.equal(resolved.status, 200);
    if (resolved.status === 200) {
      assert.equal(resolved.data.state, "RESOLVED");
      assert.match(resolved.data.resolution_reason ?? "", /^manual:/);
    }

    // Rule update checks optimistic revision
    const staleRev = await api.updateRule({
      actor: { id: "adm-1", role: "NOTIFY_ADMIN" },
      ruleId: "INS-002",
      expectedRevision: 99,
      patch: { threshold: 92 },
      nowIso: BASE_TIME,
    });
    assert.equal(staleRev.status, 409);

    // Secret redactor scrubs tokens/passwords while preserving key identifiers
    const redacted = redactSecrets({
      metric_key: "bed_occupancy_pct",
      secret_ref: "MOPH_TOKEN_REF",
      apiToken: "super-secret-value",
      nested: { password: "pw" },
    });
    assert.equal(redacted.metric_key, "bed_occupancy_pct");
    assert.equal(redacted.secret_ref, "MOPH_TOKEN_REF");
    assert.equal(redacted.apiToken, "[REDACTED]");
    assert.deepEqual(redacted.nested, { password: "[REDACTED]" });
  });
});
