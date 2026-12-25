import { DEFAULT_POLICY, type NotifyPolicy } from "./policy.js";
import { Pool } from "pg";
import { InMemoryNotifyStore, PostgresNotifyStore, type NotifyStore } from "./store.js";
import { SimulatedProviderAdapter, type ProviderAdapter } from "./outboxWorker.js";
import { SandboxWebhookAdapter, relayHeartbeatUrl } from "./sandboxAdapter.js";
import { NyflowServerCollector } from "./collectors.js";
import { NotifyScheduler } from "./scheduler.js";
import { LineAckSync } from "./lineAcks.js";
import { NotifyApiService } from "./api.js";
import { createNotifyHttpServer, createTokenResolver, type TokenActorEntry } from "./httpServer.js";
import type { AlertRule, NotificationRoute, NotifyLogger } from "./types.js";

const logger: NotifyLogger = {
  info(event, fields) {
    console.log(JSON.stringify({ at: new Date().toISOString(), level: "info", event, ...fields }));
  },
  warn(event, fields) {
    console.warn(JSON.stringify({ at: new Date().toISOString(), level: "warn", event, ...fields }));
  },
  error(event, fields) {
    console.error(JSON.stringify({ at: new Date().toISOString(), level: "error", event, ...fields }));
  },
};

const DEFAULT_MVP_RULES: readonly AlertRule[] = [
  {
    id: "INS-001",
    module: "INSIGHT",
    name: "Daily Hospital Brief 08:00",
    metric_key: "daily_hospital_brief",
    scope: "HOSPITAL",
    comparator: "SCHEDULE",
    threshold: null,
    persistence_sec: 0,
    recovery_threshold: null,
    recovery_sec: 0,
    cooldown_sec: 86400,
    severity: "INFO",
    enabled: false,
    dry_run: true,
    data_available: true,
    unavailable_reason: null,
    revision: 1,
  },
  {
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
    enabled: false,
    dry_run: true,
    data_available: true,
    unavailable_reason: null,
    revision: 1,
  },
  {
    id: "JRN-001",
    module: "JOURNEY",
    name: "OPD Waiting Count > 40",
    metric_key: "opd_waiting_count",
    scope: "OPD",
    comparator: "GT",
    threshold: 40,
    persistence_sec: 300,
    recovery_threshold: 35,
    recovery_sec: 300,
    cooldown_sec: 900,
    severity: "WARNING",
    enabled: false,
    dry_run: true,
    data_available: false,
    unavailable_reason: "Pending live OPD waiting snapshot query on HIWIN replica",
    revision: 1,
  },
  {
    id: "JRN-002",
    module: "JOURNEY",
    name: "ER Overdue by ESI >= 1",
    metric_key: "er_overdue_count",
    scope: "ER",
    comparator: "GTE",
    threshold: 1,
    persistence_sec: 60,
    recovery_threshold: 0,
    recovery_sec: 300,
    cooldown_sec: 900,
    severity: "CRITICAL",
    enabled: false,
    dry_run: true,
    data_available: false,
    unavailable_reason: "Pending verified arrival/triage/MD timestamps on HIWIN replica",
    revision: 1,
  },
  {
    id: "MON-001",
    module: "MONITOR",
    name: "Device Offline 90s or Source Stale",
    metric_key: "device_heartbeat_age_sec",
    scope: "INFRA",
    comparator: "GTE",
    threshold: 90,
    persistence_sec: 0,
    recovery_threshold: 30,
    recovery_sec: 60,
    cooldown_sec: 900,
    severity: "WARNING",
    enabled: false,
    dry_run: true,
    data_available: true,
    unavailable_reason: null,
    revision: 1,
  },
];

const DEFAULT_SANDBOX_ROUTES: readonly NotificationRoute[] = [
  {
    id: "route-sandbox-hospital",
    channel_id: "ch-mock-sandbox",
    unit: "HOSPITAL",
    severity_filter: ["INFO", "WATCH", "WARNING", "CRITICAL"],
    destination_ref: "sandbox-exec-it",
    approved_by: "pilot-setup",
    sandbox: true,
    enabled: true,
  },
  {
    id: "route-sandbox-ipd",
    channel_id: "ch-mock-sandbox",
    unit: "IPD",
    severity_filter: ["WATCH", "WARNING", "CRITICAL"],
    destination_ref: "sandbox-ipd",
    approved_by: "pilot-setup",
    sandbox: true,
    enabled: true,
  },  {
    id: "route-sandbox-infra",
    channel_id: "ch-mock-sandbox",
    unit: "INFRA",
    severity_filter: ["WARNING", "CRITICAL"],
    destination_ref: "sandbox:it-ops",
    approved_by: "pilot-setup",
    sandbox: true,
    enabled: true,
  },
];

function parseTokensFromEnv(): readonly TokenActorEntry[] {
  const raw = process.env.NOTIFY_API_TOKENS;
  if (raw) {
    return JSON.parse(raw) as TokenActorEntry[];
  }
  const fallback = process.env.NOTIFY_ADMIN_TOKEN;
  if (fallback && fallback.length >= 8) {
    return [
      {
        token: fallback,
        actor: { id: "notify-admin", role: "NOTIFY_ADMIN" },
      },
    ];
  }
  return [];
}

async function bootstrap(): Promise<void> {
  const port = Number(process.env.NOTIFY_PORT || 8095);
  const host = process.env.NOTIFY_HOST || "127.0.0.1";
  let pool: Pool | null = null;
  let store: NotifyStore;

  if (process.env.DATABASE_URL) {
    pool = new Pool({ connectionString: process.env.DATABASE_URL });
    store = new PostgresNotifyStore(pool);
    logger.info("store_initialized", { backend: "postgres" });
  } else {
    const mem = new InMemoryNotifyStore();
    for (const rule of DEFAULT_MVP_RULES) await mem.saveRule(rule);
    for (const route of DEFAULT_SANDBOX_ROUTES) await mem.saveRoute(route);
    store = mem;
    logger.warn("store_initialized", { backend: "in_memory_demo" });
  }

  const sandboxUrl = process.env.SANDBOX_WEBHOOK_URL;
  const adapterMode: "mock" | "sandbox" = sandboxUrl ? "sandbox" : "mock";
  const lineAck = process.env.NOTIFY_LINE_ACK === "true";
  const adapter: ProviderAdapter = sandboxUrl
    ? new SandboxWebhookAdapter({
        store,
        endpointUrl: sandboxUrl,
        bearerToken: process.env.SANDBOX_WEBHOOK_TOKEN,
        lineAck,
        allowLocalHttp: process.env.SANDBOX_ALLOW_LOCAL_HTTP === "true",
        allowLanHttp: process.env.SANDBOX_ALLOW_LAN_HTTP === "true",
      })
    : new SimulatedProviderAdapter();

  // "short" and "action" are drafts for the reading test; anything else keeps the current wording.
  const style = process.env.NOTIFY_TEXT_STYLE;
  const policy: NotifyPolicy = { ...DEFAULT_POLICY, textStyle: style === "short" || style === "action" ? style : "current" };
  const relayAllow = {
    allowLocalHttp: process.env.SANDBOX_ALLOW_LOCAL_HTTP === "true",
    allowLanHttp: process.env.SANDBOX_ALLOW_LAN_HTTP === "true",
  };
  const heartbeatUrl = relayHeartbeatUrl(sandboxUrl, relayAllow);
  const relayToken = process.env.SANDBOX_WEBHOOK_TOKEN;
  const collector = process.env.NYFLOW_SERVER_URL
    ? new NyflowServerCollector({
        baseUrl: process.env.NYFLOW_SERVER_URL,
        viewPassword: process.env.NYFLOW_SERVER_PASSWORD,
        dashboardUrl: process.env.NYFLOW_DASHBOARD_URL,
        internalUrl: process.env.NYFLOW_INTERNAL_URL || undefined,
        internalKey: process.env.NYFLOW_INTERNAL_KEY || undefined,
      })
    : undefined;

  const scheduler = new NotifyScheduler({
    store,
    adapter,
    collector,
    workerId: process.env.NOTIFY_WORKER_ID || `worker-${process.pid}`,
    collectIntervalMs: Number(process.env.NOTIFY_COLLECT_MS || 60_000),
    workerIntervalMs: Number(process.env.NOTIFY_WORKER_MS || 10_000),
    retentionDays: Number(process.env.NOTIFY_RETENTION_DAYS ?? 90),
    policy,
    ...(heartbeatUrl && relayToken ? { heartbeat: { url: heartbeatUrl, token: relayToken } } : {}),
    logger,
  });

  const api = new NotifyApiService(store, adapter);
  const acksUrl = lineAck ? relayHeartbeatUrl(sandboxUrl, relayAllow, "/acks") : null;
  const lineAcks = acksUrl && relayToken ? new LineAckSync({ api, store, url: acksUrl, token: relayToken, logger }) : null;
  if (lineAck && !lineAcks) logger.warn("line_acks", { state: "no_relay" });
  const dashboardStripKey = process.env.INTERNAL_ALERTS_KEY;
  // An accidentally duplicated service key must never grant the dashboard console privileges.
  const resolveActor = createTokenResolver(parseTokensFromEnv().filter((e) => e.token !== dashboardStripKey));
  const server = createNotifyHttpServer({
    api,
    store,
    scheduler,
    resolveActor,
    dashboardStripKey,
    adapterMode,
  });

  server.listen(port, host, () => {
    logger.info("nyflow_notify_started", { host, port, adapterMode });
    scheduler.start();
    lineAcks?.start();
  });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    scheduler.stop();
    lineAcks?.stop();
    server.close();
    // Docker kills the container after 10 s; anything still unsaved then shows as "unknown" next start.
    await Promise.race([Promise.all([scheduler.drain(), lineAcks?.drain()]), new Promise((resolve) => setTimeout(resolve, 9_000))]);
    if (pool) await pool.end();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}

void bootstrap();
