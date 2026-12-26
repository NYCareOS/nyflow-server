import http, { type IncomingMessage, type ServerResponse } from "node:http";
import fs from "node:fs";
import path from "node:path";
import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { MetricSnapshotInputSchema, type Actor } from "./types.js";
import type { NotifyApiService } from "./api.js";
import type { NotifyStore } from "./store.js";
import type { NotifyScheduler, SchedulerHealthState } from "./scheduler.js";

const DEFAULT_PUBLIC_DIR = path.resolve(process.cwd(), "public");

const SECURITY_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

const STATIC_FILES: Readonly<Record<string, readonly [string, string]>> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/console.css": ["console.css", "text/css; charset=utf-8"],
  "/console.js": ["console.js", "text/javascript; charset=utf-8"],
  "/alert-strip.js": ["alert-strip.js", "text/javascript; charset=utf-8"],
};

const AckBodySchema = z.object({ action_note: z.string().min(1).max(500) });
const ResolveBodySchema = z.object({ reason: z.string().min(1).max(500) });
const PatchRuleBodySchema = z.object({
  expected_revision: z.number().int().positive(),
  threshold: z.number().nullable().optional(),
  recovery_threshold: z.number().nullable().optional(),
  enabled: z.boolean().optional(),
  dry_run: z.boolean().optional(),
  cooldown_sec: z.number().int().min(0).optional(),
  change_reason: z.string().trim().min(1).max(500).optional(),
});
const ReconcileBodySchema = z.object({ delivered: z.boolean(), reason: z.string().trim().min(1).max(500) });
const SendingBodySchema = z.object({ paused: z.boolean(), reason: z.string().trim().min(1).max(500) });
const DryRunBodySchema = z.object({
  snapshot: MetricSnapshotInputSchema,
});

export interface TokenActorEntry {
  readonly token: string;
  readonly actor: Actor;
}

function tokenDigest(token: string) {
  return createHash("sha256").update(token).digest();
}

export function createTokenResolver(entries: readonly TokenActorEntry[]): (req: IncomingMessage) => Actor | null {
  const hashed = entries
    .filter((e) => e.token.length >= 8)
    .map((e) => ({
      digest: tokenDigest(e.token),
      actor: e.actor,
    }));

  return (req: IncomingMessage): Actor | null => {
    const authHeader = req.headers.authorization;
    const xToken = req.headers["x-notify-token"];
    let rawToken = "";
    if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
      rawToken = authHeader.slice(7).trim();
    } else if (typeof xToken === "string") {
      rawToken = xToken.trim();
    }
    if (!rawToken) return null;

    const given = tokenDigest(rawToken);
    for (const item of hashed) {
      if (timingSafeEqual(given, item.digest)) {
        return item.actor;
      }
    }
    return null;
  };
}

export interface NotifyHttpServerOptions {
  readonly api: NotifyApiService;
  readonly store: NotifyStore;
  readonly scheduler?: NotifyScheduler;
  readonly resolveActor: (req: IncomingMessage) => Actor | null;
  readonly dashboardStripKey?: string | undefined;
  readonly adapterMode: "mock" | "sandbox";
  readonly publicDir?: string;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
  });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req: IncomingMessage, maxBytes = 64 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error("payload_too_large");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw) as unknown;
}

function isDegraded(sched: SchedulerHealthState | null): boolean {
  return sched !== null && sched.lastCollectAt !== null && sched.consecutiveSourceProblems >= 2;
}

export function createNotifyHttpServer(opts: NotifyHttpServerOptions): http.Server {
  const publicDir = opts.publicDir ?? DEFAULT_PUBLIC_DIR;
  const stripDigest = opts.dashboardStripKey && /^[A-Za-z0-9_-]{32,128}$/.test(opts.dashboardStripKey)
    ? tokenDigest(opts.dashboardStripKey)
    : null;

  return http.createServer(async (req, res) => {
    try {
      const method = req.method ?? "GET";
      const parsedUrl = new URL(req.url ?? "/", "http://localhost");
      const pathname = parsedUrl.pathname;

      // 1. Unauthenticated /health for monitoring & dashboard failure banner (PRD Section 12)
      if (method === "GET" && pathname === "/health") {
        const outbox = await opts.store.listOutbox();
        const nowMs = Date.now();
        const pending = outbox.filter((o) => o.state === "PENDING" || o.state === "RETRY_WAIT");
        const held = pending.filter((o) => o.hold_reason);
        // Held on purpose is not "stuck", so it does not count towards the age.
        const oldestAgeSec = pending.filter((o) => !o.hold_reason).reduce((max, o) => {
          const age = Math.max(0, Math.floor((nowMs - Date.parse(o.next_attempt_at)) / 1000));
          return Math.max(max, age);
        }, 0);
        const sched = opts.scheduler?.getHealth() ?? null;
        // Stay HTTP 200 so Docker keeps the container running; "degraded" tells IT the data stopped flowing.
        return sendJson(res, 200, {
          status: isDegraded(sched) ? "degraded" : "ok",
          adapter_mode: opts.adapterMode,
          outbox_backlog: pending.length,
          oldest_pending_age_sec: oldestAgeSec,
          sending_paused: (await opts.store.getSendingControl()).paused,
          outbox_held: held.length,
          // Unknown until someone checks; failed ones for a day, so an old failure does not alarm forever.
          undelivered: outbox.filter(
            (o) =>
              o.state === "UNKNOWN" ||
              (o.state === "DEAD_LETTER" && nowMs - Date.parse(o.next_attempt_at) < 86_400_000),
          ).length,
          scheduler: sched,
        });
      }

      // 2. Static Notify Console UI & embeddable Alert Strip
      if (method === "GET" && STATIC_FILES[pathname]) {
        const [fileName, contentType] = STATIC_FILES[pathname];
        const filePath = path.join(publicDir, fileName);
        if (!fs.existsSync(filePath)) {
          return sendJson(res, 404, { error: "asset_not_found" });
        }
        const content = fs.readFileSync(filePath);
        res.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": contentType });
        res.end(content);
        return;
      }

      // 3. Authenticated & RBAC-enforced Internal API (/api/v1/notify/*)
      if (!pathname.startsWith("/api/v1/notify/")) {
        return sendJson(res, 404, { error: "not_found" });
      }

      // Server-to-server only. Never turn the strip key into a console session, or vice versa.
      if (pathname === "/api/v1/notify/dashboard-strip") {
        if (!stripDigest) return sendJson(res, 404, { error: "not_found" });
        if (method !== "GET") return sendJson(res, 405, { error: "method_not_allowed" });
        const key = req.headers["x-nyflow-strip-key"];
        if (typeof key !== "string" || !timingSafeEqual(stripDigest, tokenDigest(key))) {
          return sendJson(res, 401, { error: "authentication_required" });
        }
        const degraded = opts.scheduler
          ? opts.scheduler.isCollectionOverdue() || isDegraded(opts.scheduler.getHealth())
          : false;
        const r = await opts.api.getDashboardStrip(degraded);
        return sendJson(res, r.status, r.status === 200 ? r.data : { error: r.error });
      }

      const actor = opts.resolveActor(req);
      if (!actor) {
        return sendJson(res, 401, { error: "authentication_required" });
      }
      const nowIso = new Date().toISOString();

      if (method === "GET" && pathname === "/api/v1/notify/summary") {
        const r = await opts.api.getSummary(actor, opts.scheduler?.getHealth());
        return sendJson(res, r.status, r.status === 200 ? r.data : { error: r.error });
      }

      if (method === "GET" && pathname === "/api/v1/notify/alert-strip") {
        const mod = parsedUrl.searchParams.get("module") ?? undefined;
        const r = await opts.api.getAlertStrip(actor, mod);
        return sendJson(res, r.status, r.status === 200 ? r.data : { error: r.error });
      }

      if (method === "GET" && pathname === "/api/v1/notify/incidents") {
        const r = await opts.api.listIncidents(actor, {
          state: parsedUrl.searchParams.get("state") ?? undefined,
          module: parsedUrl.searchParams.get("module") ?? undefined,
          unit: parsedUrl.searchParams.get("unit") ?? undefined,
          severity: parsedUrl.searchParams.get("severity") ?? undefined,
        });
        return sendJson(res, r.status, r.status === 200 ? r.data : { error: r.error });
      }

      const ackMatch = /^\/api\/v1\/notify\/incidents\/([^/]+)\/ack$/.exec(pathname);
      if (method === "POST" && ackMatch?.[1]) {
        const body = AckBodySchema.safeParse(await readJsonBody(req));
        if (!body.success) return sendJson(res, 400, { error: "invalid_ack_payload" });
        const r = await opts.api.acknowledgeIncident({
          actor,
          incidentId: decodeURIComponent(ackMatch[1]),
          actionNote: body.data.action_note,
          nowIso,
        });
        return sendJson(res, r.status, r.status === 200 ? r.data : { error: r.error });
      }

      const resolveMatch = /^\/api\/v1\/notify\/incidents\/([^/]+)\/resolve$/.exec(pathname);
      if (method === "POST" && resolveMatch?.[1]) {
        const body = ResolveBodySchema.safeParse(await readJsonBody(req));
        if (!body.success) return sendJson(res, 400, { error: "invalid_resolve_payload" });
        const r = await opts.api.resolveIncidentManually({
          actor,
          incidentId: decodeURIComponent(resolveMatch[1]),
          reason: body.data.reason,
          nowIso,
        });
        return sendJson(res, r.status, r.status === 200 ? r.data : { error: r.error });
      }

      if (method === "GET" && pathname === "/api/v1/notify/rules") {
        const r = await opts.api.listRules(actor);
        return sendJson(res, r.status, r.status === 200 ? r.data : { error: r.error });
      }

      const patchRuleMatch = /^\/api\/v1\/notify\/rules\/([^/]+)$/.exec(pathname);
      if (method === "PATCH" && patchRuleMatch?.[1]) {
        const body = PatchRuleBodySchema.safeParse(await readJsonBody(req));
        if (!body.success) return sendJson(res, 400, { error: "invalid_rule_patch" });
        const { expected_revision, change_reason, ...patch } = body.data;
        const r = await opts.api.updateRule({
          actor,
          ruleId: decodeURIComponent(patchRuleMatch[1]),
          expectedRevision: expected_revision,
          patch,
          changeReason: change_reason,
          nowIso,
        });
        return sendJson(res, r.status, r.status === 200 ? r.data : { error: r.error });
      }

      const dryRunMatch = /^\/api\/v1\/notify\/rules\/([^/]+)\/dry-run$/.exec(pathname);
      if (method === "POST" && dryRunMatch?.[1]) {
        const body = DryRunBodySchema.safeParse(await readJsonBody(req));
        if (!body.success) return sendJson(res, 400, { error: "invalid_dry_run_payload" });
        const r = await opts.api.dryRunRule({
          actor,
          ruleId: decodeURIComponent(dryRunMatch[1]),
          snapshotInput: body.data.snapshot,
          nowIso,
        });
        return sendJson(res, r.status, r.status === 200 ? r.data : { error: r.error });
      }

      if (method === "GET" && pathname === "/api/v1/notify/routes") {
        const r = await opts.api.listRoutes(actor);
        return sendJson(res, r.status, r.status === 200 ? r.data : { error: r.error });
      }

      const testRouteMatch = /^\/api\/v1\/notify\/routes\/([^/]+)\/test$/.exec(pathname);
      if (method === "POST" && testRouteMatch?.[1]) {
        const r = await opts.api.testSandboxRoute({
          actor,
          routeId: decodeURIComponent(testRouteMatch[1]),
          nowIso,
        });
        return sendJson(res, r.status, r.status === 200 ? r.data : { error: r.error });
      }

      if (method === "GET" && pathname === "/api/v1/notify/deliveries") {
        const r = await opts.api.listDeliveries(actor);
        return sendJson(res, r.status, r.status === 200 ? r.data : { error: r.error });
      }

      const retryMatch = /^\/api\/v1\/notify\/deliveries\/([^/]+)\/retry$/.exec(pathname);
      if (method === "POST" && retryMatch?.[1]) {
        const r = await opts.api.retryDelivery({
          actor,
          outboxId: decodeURIComponent(retryMatch[1]),
          nowIso,
        });
        return sendJson(res, r.status, r.status === 200 ? r.data : { error: r.error });
      }

      const reconcileMatch = /^\/api\/v1\/notify\/deliveries\/([^/]+)\/reconcile$/.exec(pathname);
      if (method === "POST" && reconcileMatch?.[1]) {
        const body = ReconcileBodySchema.safeParse(await readJsonBody(req));
        if (!body.success) return sendJson(res, 400, { error: "invalid_reconcile_payload" });
        const r = await opts.api.reconcileDelivery({
          actor,
          outboxId: decodeURIComponent(reconcileMatch[1]),
          ...body.data,
          nowIso,
        });
        return sendJson(res, r.status, r.status === 200 ? r.data : { error: r.error });
      }

      if (method === "POST" && pathname === "/api/v1/notify/sending") {
        const body = SendingBodySchema.safeParse(await readJsonBody(req));
        if (!body.success) return sendJson(res, 400, { error: "invalid_sending_payload" });
        const r = await opts.api.setSending({ actor, ...body.data, nowIso });
        return sendJson(res, r.status, r.status === 200 ? r.data : { error: r.error });
      }

      if (method === "GET" && pathname === "/api/v1/notify/audit") {
        const r = await opts.api.listAuditLogs(actor);
        return sendJson(res, r.status, r.status === 200 ? r.data : { error: r.error });
      }

      return sendJson(res, 404, { error: "not_found" });
    } catch (err) {
      if (err instanceof SyntaxError) {
        return sendJson(res, 400, { error: "invalid_json" });
      }
      if (err instanceof Error && err.message === "payload_too_large") {
        return sendJson(res, 413, { error: "payload_too_large" });
      }
      return sendJson(res, 500, { error: "internal_server_error" });
    }
  });
}
