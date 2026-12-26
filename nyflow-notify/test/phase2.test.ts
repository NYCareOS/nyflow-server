import { describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  InMemoryNotifyStore,
  MockProviderAdapter,
  NotifyApiService,
  NotifyScheduler,
  SandboxWebhookAdapter,
  isPrivateLanIPv4,
  createNotifyHttpServer,
  createTokenResolver,
  mapNyflowServerToSnapshots,
  renderAlertFlex,
  renderAlertMessage,
  renderCustomTemplate,
  renderDailyBrief,
  renderDailyBriefFlex,
  scopeLabelThai,
  validateOutboundPayload,
  type AlertRule,
  type NotificationRoute,
} from "../src/index.js";

function seedRule(overrides: Partial<AlertRule> = {}): AlertRule {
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

function seedRoute(overrides: Partial<NotificationRoute> = {}): NotificationRoute {
  return {
    id: "route-sandbox-ipd",
    channel_id: "ch-sandbox",
    unit: "IPD",
    severity_filter: ["INFO", "WATCH", "WARNING", "CRITICAL"],
    destination_ref: "sandbox-ipd-group",
    approved_by: "pilot-lead",
    sandbox: true,
    enabled: true,
    ...overrides,
  };
}

describe("Phase 2 — Thai Templates, P2 Flex Cards & Allowlist", () => {
  it("renders Daily Brief in Asia/Bangkok Buddhist date, omits LAN URL, and never fakes 0 for missing/masked counts", () => {
    const input = {
      generatedAtIso: "2026-12-21T01:00:00Z", // 08:00 Asia/Bangkok
      opdCumulative: 128,
      erCumulative: -1, // small-cell suppressed
      occupiedBeds: 82,
      openBeds: 90,
      fetchedAtLabel: "2026-12-21 07:59",
      qualityStatus: "PARTIAL" as const,
      missingParts: ["lab"],
      dashboardUrl: "https://nyflow.local",
    };
    const text = renderDailyBrief(input);

    assert.match(text, /^◷ ข้อมูลบางส่วน · สรุปเช้า รพ\.น้ำยืน 08:00 น\./);
    assert.match(text, /เตียง: ว่าง 8 จาก 90 เตียง \(ใช้ 82\)/);
    assert.match(text, /OPD สะสม: 128 ราย · ER สะสม: < 5 ราย \(ซ่อนตามนโยบาย\)/);
    assert.match(text, /ขาดข้อมูล: lab/);
    assert.match(text, /ข้อมูลเวลา 07:59 น\./);
    assert.doesNotMatch(text, /nyflow\.local|ทำต่อ:/);

    const flex = renderDailyBriefFlex(input);
    assert.equal(flex.type, "flex");
    assert.ok(flex.altText.length <= 400);
    assert.equal(flex.contents.header?.backgroundColor, "#E2E8F0");
    assert.match(flex.altText, /ข้อมูลบางส่วน.*รพ\.น้ำยืน/);
  });

  it("warns BEFORE numbers when Daily Brief is STALE and uses Buddhist Era dates only", () => {
    const input = {
      generatedAtIso: "2026-12-26T01:30:00Z", // 08:30 Bangkok
      opdCumulative: 35,
      erCumulative: -3,
      occupiedBeds: 75,
      rounded: true,
      openBeds: 90,
      fetchedAtLabel: "2026-12-25 23:15",
      qualityStatus: "STALE" as const,
      missingParts: [],
      dashboardUrl: "http://nyflow.local/",
    };
    const text = renderDailyBrief(input);
    const warnIdx = text.indexOf("ข้อมูลเก่า");
    const numIdx = text.indexOf("เตียง:");
    assert.ok(warnIdx >= 0 && warnIdx < numIdx, "stale warning appears before numbers");
    assert.match(text, /25\/12\/2569 23:15 น\./);
    assert.doesNotMatch(text, /2026-12-25|nyflow\.local|ทำต่อ:/);

    const flex = renderDailyBriefFlex(input);
    assert.match(flex.altText, /^◷ ข้อมูลเก่า · สรุปเช้า รพ\.น้ำยืน/);
    const bodyTexts = flex.contents.body.contents.filter((c) => c.type === "text");
    assert.match(bodyTexts[0]!.text, /คำเตือน: ข้อมูลล่าช้า/);
    assert.equal(bodyTexts[0]!.color, "#991B1B");
  });

  it("says the counts are approximate when Insight rounds today's counts", () => {
    const text = renderDailyBrief({
      generatedAtIso: "2026-12-21T01:00:00Z", opdCumulative: 130, erCumulative: -1, occupiedBeds: 80, openBeds: 90, rounded: true,
      fetchedAtLabel: "2026-12-21 07:59", qualityStatus: "VALID", missingParts: [],
    });
    assert.match(text, /OPD สะสม: ราว 130 ราย · ER สะสม: < 5/);
    assert.match(text, /เตียง: ว่างราว 10 จาก 90 เตียง \(ใช้ราว 80\)/);
    const few = renderDailyBrief({
      generatedAtIso: "2026-12-21T01:00:00Z", opdCumulative: 130, erCumulative: -3, occupiedBeds: 80, openBeds: 90, rounded: true,
      fetchedAtLabel: "2026-12-21 07:59", qualityStatus: "VALID", missingParts: [],
    });
    assert.match(few, /ER สะสม: 0-4 ราย/);
  });

  it("enforces template variable allowlist and blocks PHI in rendered text and Flex cards", () => {
    const blockedVar = renderCustomTemplate({
      body: "Unit {{unit}} has {{secret_col}}",
      allowedVariables: ["unit"],
      variables: { unit: "OPD", secret_col: "123" },
    });
    assert.equal(blockedVar.ok, false);

    const blockedPhi = renderCustomTemplate({
      body: "Alert {{note}}",
      allowedVariables: ["note"],
      variables: { note: "HN: 123456" },
    });
    assert.equal(blockedPhi.ok, false);

    const ok = renderCustomTemplate({
      body: "[NYFlow] {{unit}} รอตรวจ {{count}} ราย",
      allowedVariables: ["unit", "count"],
      variables: { unit: "OPD", count: 45 },
    });
    assert.equal(ok.ok, true);
    if (ok.ok) assert.equal(ok.text, "[NYFlow] OPD รอตรวจ 45 ราย");

    const flexWithPhi = validateOutboundPayload({
      text: "◆ เตียงใกล้เต็ม",
      flex: {
        type: "flex",
        altText: "◆ เตียงใกล้เต็ม",
        contents: {
          type: "bubble",
          body: { type: "box", layout: "vertical", contents: [{ type: "text", text: "ผู้ป่วย HN 0012345" }] },
        },
      },
      module: "INSIGHT",
      severity: "WARNING",
      incident_id: "inc-phi",
      event_type: "OPENED",
      dry_run: true,
    });
    assert.equal(flexWithPhi.ok, false);
  });

  it("renders RECOVERY as compact plain text only (no Flex card) with start/end time and short ref", () => {
    const args = {
      rule: seedRule(),
      incidentId: "00000000-0000-4000-8000-000000000101",
      eventType: "RECOVERY" as const,
      openedAtIso: "2026-12-21T02:00:00Z",
      snapshot: {
        metric_key: "bed_occupancy_pct",
        scope: "IPD",
        window_start: "2026-12-21T02:15:00Z",
        window_end: "2026-12-21T02:20:00Z",
        observed_at: "2026-12-21T02:20:00Z",
        value: 82.5,
        denominator: 80,
        sample_size: undefined,
        unit: "%",
        source: "nyflow-insight",
        quality_status: "VALID" as const,
        quality_reasons: [],
        coverage: 1,
        definition_version: "v1",
      },
    };
    const text = renderAlertMessage(args);
    assert.match(text, /^✓ ปกติแล้ว · หอผู้ป่วยใน \(IPD\) · เตียงกลับสู่เกณฑ์ปกติ/);
    assert.match(text, /เริ่ม 09:00 น\. · ปิด 09:20 น\. · #00000101/);
    assert.doesNotMatch(text, /00000000-0000-4000-8000-000000000101|ทำต่อ:|nyflow\.local/);
    assert.equal(renderAlertFlex(args), null, "RECOVERY uses plain text only");
  });

  it("clarifies rounding paradox without leaking exact count, and distinguishes REMINDER time vs worse", () => {
    const snapParadox = {
      metric_key: "bed_occupancy_pct",
      scope: "IPD",
      window_start: "2026-12-26T02:05:00Z",
      window_end: "2026-12-26T02:10:00Z",
      observed_at: "2026-12-26T02:10:00Z",
      value: 90.0,
      display_value: 88.9,
      denominator: 90,
      sample_size: undefined,
      unit: "%",
      source: "nyflow-insight",
      quality_status: "VALID" as const,
      quality_reasons: [],
      coverage: 1,
      definition_version: "v1",
      approx: true,
    };
    const openText = renderAlertMessage({
      rule: seedRule(),
      incidentId: "00000000-0000-4000-8000-000000000101",
      eventType: "OPENED",
      snapshot: snapParadox,
    });
    assert.match(openText, /ข้อมูลจริงถึงเกณฑ์ >= 90% · แสดงเลขปัด/);
    assert.doesNotMatch(openText, /81|88\.9|ทำต่อ:/);

    const openFlex = renderAlertFlex({
      rule: seedRule(),
      incidentId: "00000000-0000-4000-8000-000000000101",
      eventType: "OPENED",
      snapshot: snapParadox,
    });
    assert.equal(openFlex?.contents.header?.backgroundColor, "#FEF3C7");

    const remTime = renderAlertFlex({
      rule: seedRule(),
      incidentId: "00000000-0000-4000-8000-000000000101",
      eventType: "REMINDER",
      reminderReason: "time",
      snapshot: snapParadox,
    });
    assert.equal(remTime?.contents.header?.backgroundColor, "#FEF3C7");
    assert.match(remTime?.altText ?? "", /^◆ เตือนซ้ำ · หอผู้ป่วยใน \(IPD\).*\(09:10 น\.\)$/);

    const remWorseUnackText = renderAlertMessage({
      rule: seedRule(),
      incidentId: "00000000-0000-4000-8000-000000000101",
      eventType: "REMINDER",
      reminderReason: "worse",
      acknowledged: false,
      snapshot: { ...snapParadox, value: 96.7, display_value: 94.4 },
    });
    const remWorseUnackFlex = renderAlertFlex({
      rule: seedRule(),
      incidentId: "00000000-0000-4000-8000-000000000101",
      eventType: "REMINDER",
      reminderReason: "worse",
      acknowledged: false,
      snapshot: { ...snapParadox, value: 96.7, display_value: 94.4 },
    });
    assert.match(remWorseUnackText, /^▲ แย่ลงอีก · หอผู้ป่วยใน \(IPD\)/);
    assert.match(remWorseUnackText, /ยังไม่มีผู้รับทราบ/);
    assert.doesNotMatch(remWorseUnackText, /รับทราบแล้ว/);
    assert.match(remWorseUnackFlex?.altText ?? "", /^▲ แย่ลงอีก · หอผู้ป่วยใน \(IPD\).*\(09:10 น\.\)$/);

    const remWorseText = renderAlertMessage({
      rule: seedRule(),
      incidentId: "00000000-0000-4000-8000-000000000101",
      eventType: "REMINDER",
      reminderReason: "worse",
      acknowledged: true,
      snapshot: { ...snapParadox, value: 96.7, display_value: 94.4 },
    });
    const remWorseFlex = renderAlertFlex({
      rule: seedRule(),
      incidentId: "00000000-0000-4000-8000-000000000101",
      eventType: "REMINDER",
      reminderReason: "worse",
      acknowledged: true,
      snapshot: { ...snapParadox, value: 96.7, display_value: 94.4 },
    });
    assert.match(remWorseText, /^▲ แย่ลงอีก · หอผู้ป่วยใน \(IPD\)/);
    assert.match(remWorseText, /แจ้งเพิ่มแม้รับทราบแล้ว/);
    assert.equal(remWorseFlex?.contents.header?.backgroundColor, "#991B1B");
    assert.match(remWorseFlex?.altText ?? "", /^▲ แย่ลงอีก · หอผู้ป่วยใน \(IPD\).*แจ้งเพิ่มแม้รับทราบแล้ว \(09:10 น\.\)$/);
  });

  it("uses unified Thai unit labels and Thai wording across MON-001, JRN-001, and JRN-002", () => {
    assert.equal(scopeLabelThai("IPD"), "หอผู้ป่วยใน (IPD)");
    assert.equal(scopeLabelThai("ER"), "ห้องฉุกเฉิน (ER)");
    assert.equal(scopeLabelThai("OPD"), "ผู้ป่วยนอก (OPD)");
    assert.equal(scopeLabelThai("INFRA"), "ระบบ IT");
    assert.equal(scopeLabelThai("HOSPITAL"), "ทั้ง รพ.");

    const infraMsg = renderAlertMessage({
      rule: seedRule({ id: "MON-001", module: "MONITOR", name: "Device Offline 90s", scope: "INFRA", threshold: 90, severity: "WARNING" }),
      incidentId: "00000000-0000-4000-8000-000000000202",
      eventType: "OPENED",
      snapshot: {
        metric_key: "device_heartbeat_age_sec",
        scope: "INFRA",
        window_start: "2026-12-21T02:15:00Z",
        window_end: "2026-12-21T02:20:00Z",
        observed_at: "2026-12-21T02:20:00Z",
        value: 180,
        denominator: undefined,
        sample_size: undefined,
        unit: "sec",
        source: "nyflow-monitor",
        quality_status: "VALID",
        quality_reasons: [],
        coverage: 1,
        definition_version: "v1",
      },
    });
    assert.match(infraMsg, /^◆ ข้อมูล HiWin ล่าช้า · ระบบ IT/);
    assert.match(infraMsg, /ล่าช้า 3 นาที \(เกณฑ์ >= 1 นาที 30 วินาที\)/);
    assert.doesNotMatch(infraMsg, /\(INFRA\)|sec|Device Offline/);

    const opdMsg = renderAlertMessage({
      rule: seedRule({ id: "JRN-001", module: "JOURNEY", name: "OPD Waiting Count > 40", scope: "OPD", comparator: "GT", threshold: 40, severity: "WARNING" }),
      incidentId: "00000000-0000-4000-8000-000000000303",
      eventType: "OPENED",
      snapshot: {
        metric_key: "opd_waiting_count",
        scope: "OPD",
        window_start: "2026-12-21T02:15:00Z",
        window_end: "2026-12-21T02:20:00Z",
        observed_at: "2026-12-21T02:20:00Z",
        value: 48,
        denominator: undefined,
        sample_size: undefined,
        unit: "ราย",
        source: "nyflow-journey",
        quality_status: "VALID",
        quality_reasons: [],
        coverage: 1,
        definition_version: "v1",
      },
    });
    assert.match(opdMsg, /^◆ คิวรอตรวจหนาแน่น · ผู้ป่วยนอก \(OPD\)/);
    assert.doesNotMatch(opdMsg, /OPD Waiting Count/);

    const erFlex = renderAlertFlex({
      rule: seedRule({ id: "JRN-002", module: "JOURNEY", name: "ER Overdue by ESI >= 1", scope: "ER", threshold: 1, persistence_sec: 0, severity: "CRITICAL" }),
      incidentId: "00000000-0000-4000-8000-000000000404",
      eventType: "OPENED",
      snapshot: {
        metric_key: "er_overdue_count",
        scope: "ER",
        window_start: "2026-12-21T02:15:00Z",
        window_end: "2026-12-21T02:20:00Z",
        observed_at: "2026-12-21T02:20:00Z",
        value: 2,
        denominator: undefined,
        sample_size: undefined,
        unit: "ราย",
        source: "nyflow-journey",
        quality_status: "VALID",
        quality_reasons: [],
        coverage: 1,
        definition_version: "v1",
      },
    });
    assert.equal(erFlex?.contents.header?.backgroundColor, "#991B1B");
    assert.match(erFlex?.altText ?? "", /^▲ วิกฤต · ห้องฉุกเฉิน \(ER\) · ผู้ป่วยรอนานเกิน ESI/);
  });
});

describe("Phase 2 — NYFlow Insight Collector Mapper", () => {
  it("maps valid /health and /api/data into bed_occupancy_pct, monitor health, and daily brief", () => {
    const bundle = mapNyflowServerToSnapshots({
      health: { web: "ok", data: "ok", fetchedAt: "2026-12-21 08:00", scan: "ok" },
      data: {
        status: { fetchedAt: "2026-12-21 08:00", stale: false, stopped: false, error: null },
        today: {
          clin: [
            { id: "10100", label: "OPD ทั่วไป", n: 140 },
            { id: "20100", label: "ฉุกเฉิน ER", n: 22 },
          ],
          ward: {
            used: 74,
            rows: [
              ["Ward1", 38, 40, 5, 3],
              ["Ward2", 36, 40, 4, 2],
              ["ห้องคลอด LR", -1, null, 0, 0],
            ],
          },
          missing: [],
          balanced: true,
        },
      },
      nowIso: "2026-12-21T01:01:00Z",
    });

    assert.equal(bundle.sourceHealth, "ok");
    const bed = bundle.snapshots.find((s) => s.metric_key === "bed_occupancy_pct");
    assert.equal(bed?.value, 92.5);
    assert.equal(bed?.denominator, 80);
    assert.equal(bed?.quality_status, "VALID");

    const mon = bundle.snapshots.find((s) => s.metric_key === "device_heartbeat_age_sec");
    assert.equal(mon?.value, 0);
    assert.equal(bundle.dailyBrief.opdCumulative, 140);
    assert.equal(bundle.dailyBrief.erCumulative, 22);
  });

  it("marks bed occupancy UNAVAILABLE when denominator=0 or masked, and triggers MON-001 when unreachable", () => {
    const unreachable = mapNyflowServerToSnapshots({
      health: null,
      data: null,
      nowIso: "2026-12-21T01:01:00Z",
    });
    assert.equal(unreachable.sourceHealth, "error");
    const bed = unreachable.snapshots.find((s) => s.metric_key === "bed_occupancy_pct");
    assert.equal(bed?.value, null);
    assert.equal(bed?.quality_status, "UNAVAILABLE");
    const mon = unreachable.snapshots.find((s) => s.metric_key === "device_heartbeat_age_sec");
    assert.equal(mon?.value, 999);
  });
});

describe("Phase 2 — SandboxWebhookAdapter", () => {
  it("blocks non-sandbox routes and maps 200/429/500/400/timeout properly", async () => {
    const store = new InMemoryNotifyStore();
    await store.saveRoute(seedRoute({ id: "route-sb", sandbox: true, enabled: true }));
    await store.saveRoute(seedRoute({ id: "route-prod", sandbox: false, enabled: true }));

    let nextStatus = 200;
    let delayMs = 0;
    const mockProvider = http.createServer((_req, res) => {
      setTimeout(() => {
        if (nextStatus === 429) {
          res.writeHead(429, { "Retry-After": "30" });
          res.end("rate limited");
          return;
        }
        res.writeHead(nextStatus, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: "sb-msg-001" }));
      }, delayMs);
    });

    await new Promise<void>((resolve) => mockProvider.listen(0, "127.0.0.1", resolve));
    const port = (mockProvider.address() as AddressInfo).port;

    try {
      const adapter = new SandboxWebhookAdapter({
        store,
        endpointUrl: `http://127.0.0.1:${port}/webhook`,
        allowLocalHttp: true,
        timeoutMs: 120,
      });

      const payload = {
        text: "[NYFlow Insight | WARNING] Test message",
        module: "INSIGHT" as const,
        severity: "WARNING" as const,
        incident_id: "inc-1",
        event_type: "OPENED" as const,
        dry_run: true,
      };

      // Non-sandbox route MUST be rejected without hitting network
      const blocked = await adapter.send({ payload, routeId: "route-prod", idempotencyKey: "k0" });
      assert.equal(blocked.kind, "rejected");
      if (blocked.kind === "rejected") assert.equal(blocked.errorCategory, "non_sandbox_route_blocked");

      // 200 OK
      nextStatus = 200;
      const ok = await adapter.send({ payload, routeId: "route-sb", idempotencyKey: "k1" });
      assert.deepEqual(ok, { kind: "accepted", providerRef: "sb-msg-001" });

      // 429 with Retry-After
      nextStatus = 429;
      const rl = await adapter.send({ payload, routeId: "route-sb", idempotencyKey: "k2" });
      assert.equal(rl.kind, "retryable");
      if (rl.kind === "retryable") assert.equal(rl.retryAfterSec, 30);

      // 400 permanent rejection
      nextStatus = 400;
      const rej = await adapter.send({ payload, routeId: "route-sb", idempotencyKey: "k3" });
      assert.equal(rej.kind, "rejected");

      // Timeout -> UNKNOWN (never blindly retry)
      nextStatus = 200;
      delayMs = 300;
      const timeout = await adapter.send({ payload, routeId: "route-sb", idempotencyKey: "k4" });
      assert.equal(timeout.kind, "unknown");
    } finally {
      mockProvider.close();
    }
  });
});

describe("Phase 2 — Scheduler, HTTP Server, RBAC & Alert Strip", () => {
  it("runs collector -> rule evaluation -> Daily Brief dedup -> HTTP API + RBAC + Alert Strip", async () => {
    const store = new InMemoryNotifyStore();
    await store.saveRule(
      seedRule({
        id: "INS-001",
        name: "Daily Hospital Brief 08:00",
        metric_key: "daily_hospital_brief",
        scope: "HOSPITAL",
        comparator: "SCHEDULE",
        threshold: null,
        persistence_sec: 0,
        severity: "INFO",
        enabled: true,
        dry_run: false,
      }),
    );
    await store.saveRule(seedRule({ id: "INS-002", persistence_sec: 0, enabled: true, dry_run: false }));
    await store.saveRule(
      seedRule({
        id: "JRN-002",
        module: "JOURNEY",
        name: "ER Overdue",
        metric_key: "er_overdue_count",
        scope: "ER",
        enabled: false,
        dry_run: true,
        data_available: false,
        unavailable_reason: "Pending verified ER timestamps",
      }),
    );
    await store.saveRoute(seedRoute({ id: "route-sb-hosp", unit: "HOSPITAL", sandbox: true }));
    await store.saveRoute(seedRoute({ id: "route-sb-ipd", unit: "IPD", sandbox: true }));
    await store.saveRoute(seedRoute({ id: "route-prod-ipd", unit: "IPD", sandbox: false }));

    const adapter = new MockProviderAdapter();
    const scheduler = new NotifyScheduler({
      store,
      adapter,
      workerId: "test-worker",
      collector: {
        async collect(nowIso) {
          return mapNyflowServerToSnapshots({
            health: { web: "ok", data: "ok", fetchedAt: "2026-12-21 08:00" },
            data: {
              status: { fetchedAt: "2026-12-21 08:00", stale: false, stopped: false, error: null },
              today: {
                clin: [
                  { id: "10100", label: "OPD", n: 120 },
                  { id: "20100", label: "ER", n: 18 },
                ],
                ward: { used: 76, rows: [["Ward1", 38, 40, 2, 1], ["Ward2", 38, 40, 2, 1]] },
                missing: [],
                balanced: true,
              },
            },
            nowIso,
          });
        },
      },
    });

    // Trigger at 08:00 Asia/Bangkok (01:00Z) twice -> Daily Brief must dedup, INS-002 opens once
    await scheduler.runCollectOnce("2026-12-21T01:00:00Z");
    await scheduler.runCollectOnce("2026-12-21T01:02:00Z");
    await scheduler.runWorkerOnce("2026-12-21T01:02:05Z");

    const outbox = await store.listOutbox();
    const briefDeliveries = outbox.filter((o) => o.idempotency_key.startsWith("schedule:INS-001:2026-12-21"));
    assert.equal(briefDeliveries.length, 1);

    const api = new NotifyApiService(store, adapter);
    const resolveActor = createTokenResolver([
      { token: "admin-secret-token-1", actor: { id: "u-admin", role: "NOTIFY_ADMIN" } },
      { token: "research-secret-token-1", actor: { id: "u-res", role: "RESEARCH_TEAM" } },
    ]);

    const server = createNotifyHttpServer({
      api,
      store,
      scheduler,
      resolveActor,
      adapterMode: "mock",
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      // 1. /health unauthenticated + static console & alert-strip
      const healthRes = await fetch(`${baseUrl}/health`);
      assert.equal(healthRes.status, 200);
      const htmlRes = await fetch(`${baseUrl}/`);
      assert.equal(htmlRes.status, 200);
      assert.ok(htmlRes.headers.get("content-security-policy")?.includes("script-src 'self'"));
      const stripJsRes = await fetch(`${baseUrl}/alert-strip.js`);
      assert.equal(stripJsRes.status, 200);

      // 2. Auth & RBAC enforcement
      const unauth = await fetch(`${baseUrl}/api/v1/notify/incidents`);
      assert.equal(unauth.status, 401);

      const research = await fetch(`${baseUrl}/api/v1/notify/incidents`, {
        headers: { "X-Notify-Token": "research-secret-token-1" },
      });
      assert.equal(research.status, 403);

      // 3. Shared Alert Strip returns the open INS-002 incident
      const stripRes = await fetch(`${baseUrl}/api/v1/notify/alert-strip?module=INSIGHT`, {
        headers: { Authorization: "Bearer admin-secret-token-1" },
      });
      assert.equal(stripRes.status, 200);
      const stripJson = (await stripRes.json()) as { active: { id: string; rule_id: string }[] };
      assert.equal(stripJson.active.length, 1);
      assert.equal(stripJson.active[0]?.rule_id, "INS-002");

      // 4. Cannot enable JRN-002 while data_available=false
      const patchRes = await fetch(`${baseUrl}/api/v1/notify/rules/JRN-002`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          "X-Notify-Token": "admin-secret-token-1",
        },
        body: JSON.stringify({ expected_revision: 1, enabled: true }),
      });
      assert.equal(patchRes.status, 409);

      // 4b. Disabling a rule records the operator's change_reason in the audit trail
      const ins002 = await store.getRule("INS-002");
      assert.ok(ins002);
      const disableRes = await fetch(`${baseUrl}/api/v1/notify/rules/INS-002`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", "X-Notify-Token": "admin-secret-token-1" },
        body: JSON.stringify({ expected_revision: ins002.revision, enabled: false, change_reason: "ทดสอบปิดชั่วคราว" }),
      });
      assert.equal(disableRes.status, 200);
      const audit = await store.listAuditLogs();
      const lastRuleAudit = [...audit].reverse().find((a) => a.action === "rule.update");
      assert.equal(lastRuleAudit?.redacted_before_after["change_reason"], "ทดสอบปิดชั่วคราว");
      const reenable = await fetch(`${baseUrl}/api/v1/notify/rules/INS-002`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", "X-Notify-Token": "admin-secret-token-1" },
        body: JSON.stringify({ expected_revision: ins002.revision + 1, enabled: true }),
      });
      assert.equal(reenable.status, 200);

      // 5. Dry-run endpoint works without creating new incidents
      const dryRes = await fetch(`${baseUrl}/api/v1/notify/rules/INS-002/dry-run`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Notify-Token": "admin-secret-token-1",
        },
        body: JSON.stringify({
          snapshot: {
            metric_key: "bed_occupancy_pct",
            scope: "IPD",
            window_start: "2026-12-21T01:00:00Z",
            window_end: "2026-12-21T01:05:00Z",
            observed_at: "2026-12-21T01:05:00Z",
            value: 95,
            denominator: 80,
            unit: "%",
            source: "nyflow-insight",
            coverage: 1,
            definition_version: "v1",
          },
        }),
      });
      assert.equal(dryRes.status, 200);

      // 6. Sandbox route test succeeds, prod route test blocked with 403
      const sbTest = await fetch(`${baseUrl}/api/v1/notify/routes/route-sb-ipd/test`, {
        method: "POST",
        headers: { "X-Notify-Token": "admin-secret-token-1" },
      });
      assert.equal(sbTest.status, 200);

      const prodTest = await fetch(`${baseUrl}/api/v1/notify/routes/route-prod-ipd/test`, {
        method: "POST",
        headers: { "X-Notify-Token": "admin-secret-token-1" },
      });
      assert.equal(prodTest.status, 403);
    } finally {
      server.close();
    }
  });
});

describe("Relay over LAN — SandboxWebhookAdapter allowLanHttp", () => {
  it("recognises only private IPv4 ranges", () => {
    for (const ip of ["10.0.0.5", "172.16.1.1", "172.31.255.1", "192.168.1.50"]) assert.equal(isPrivateLanIPv4(ip), true, ip);
    for (const ip of ["8.8.8.8", "172.32.0.1", "192.169.0.1", "relay.example.com", "999.168.1.1", "127.0.0.1"]) {
      assert.equal(isPrivateLanIPv4(ip), false, ip);
    }
  });

  it("blocks LAN http unless allowLanHttp is on, and never allows public http", async () => {
    const store = new InMemoryNotifyStore();
    await store.saveRoute(seedRoute({ id: "route-sb", sandbox: true, enabled: true }));
    const payload = {
      text: "[NYFlow Insight | WARNING] Test message",
      module: "INSIGHT" as const,
      severity: "WARNING" as const,
      incident_id: "inc-1",
      event_type: "OPENED" as const,
      dry_run: true,
    };
    const neverFetch = (async () => {
      throw new Error("must not fetch");
    }) as unknown as typeof fetch;
    const okFetch = (async () => new Response(JSON.stringify({ id: "relay-1" }), { status: 200 })) as unknown as typeof fetch;

    const off = new SandboxWebhookAdapter({ store, endpointUrl: "http://192.168.1.50:8096/send", fetchImpl: neverFetch });
    const r1 = await off.send({ payload, routeId: "route-sb", idempotencyKey: "lan-1" });
    assert.deepEqual(r1, { kind: "rejected", errorCategory: "insecure_endpoint_protocol" });

    const pub = new SandboxWebhookAdapter({ store, endpointUrl: "http://8.8.8.8/send", allowLanHttp: true, fetchImpl: neverFetch });
    const r2 = await pub.send({ payload, routeId: "route-sb", idempotencyKey: "lan-2" });
    assert.deepEqual(r2, { kind: "rejected", errorCategory: "insecure_endpoint_protocol" });

    const on = new SandboxWebhookAdapter({ store, endpointUrl: "http://192.168.1.50:8096/send", allowLanHttp: true, fetchImpl: okFetch });
    const r3 = await on.send({ payload, routeId: "route-sb", idempotencyKey: "lan-3" });
    assert.deepEqual(r3, { kind: "accepted", providerRef: "relay-1" });
  });
});
