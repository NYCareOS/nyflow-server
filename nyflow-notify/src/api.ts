import { randomUUID } from "node:crypto";
import type {
  Actor,
  AlertIncident,
  AlertRule,
  AuditLogEntry,
  MetricSnapshotInput,
  NotificationLogEntry,
  NotificationRoute,
  OutboxRecord,
  OutboundPayload,
  ProviderSendResult,
} from "./types.js";
import { authorize } from "./rbac.js";
import { redactSecrets, validateOutboundPayload } from "./privacy.js";
import { evaluateDataQuality } from "./qualityGate.js";
import { evaluateRule, type EvaluationOutcome } from "./ruleEngine.js";
import type { ProviderAdapter } from "./outboxWorker.js";
import type { NotifyStore } from "./store.js";
import type { SchedulerHealthState } from "./scheduler.js";

export type ApiResponse<T> =
  | { readonly status: 200; readonly data: T }
  | { readonly status: 400 | 403 | 404 | 409; readonly error: string };

export interface IncidentFilter {
  readonly state?: string | undefined;
  readonly module?: string | undefined;
  readonly unit?: string | undefined;
  readonly severity?: string | undefined;
}

export interface AlertStripItem {
  readonly id: string;
  readonly rule_id: string;
  readonly rule_name: string;
  readonly module: AlertRule["module"];
  readonly scope: string;
  readonly state: AlertIncident["state"];
  readonly severity: AlertIncident["severity"];
  readonly opened_at: string | null;
  readonly acknowledged_at: string | null;
  readonly data_stale: boolean;
}

const ACTIVE_STRIP_STATES = new Set<AlertIncident["state"]>([
  "OPEN",
  "ACKNOWLEDGED",
  "RECOVERY_PENDING",
]);

/**
 * Section 10: Internal API service handlers with server-side RBAC,
 * revision conflict checking, dry-run evaluation, sandbox route testing,
 * shared alert-strip projection, and redacted audit trails.
 */
export class NotifyApiService {
  constructor(
    private readonly store: NotifyStore,
    private readonly adapter?: ProviderAdapter,
  ) {}

  async listIncidents(
    actor: Actor,
    filter?: IncidentFilter,
  ): Promise<ApiResponse<readonly AlertIncident[]>> {
    const auth = authorize(actor, "incidents:read");
    if (!auth.allowed) return { status: 403, error: auth.reason };

    const [incidents, rules] = await Promise.all([
      this.store.listIncidents(),
      this.store.listRules(),
    ]);
    const ruleMap = new Map(rules.map((r) => [r.id, r]));

    const filtered = incidents.filter((inc) => {
      if (filter?.state && inc.state !== filter.state) return false;
      if (filter?.unit && inc.scope !== filter.unit) return false;
      if (filter?.severity && inc.severity !== filter.severity) return false;
      if (filter?.module) {
        const rule = ruleMap.get(inc.rule_id);
        if (!rule || rule.module !== filter.module) return false;
      }
      return true;
    });
    return { status: 200, data: filtered };
  }

  async getAlertStrip(
    actor: Actor,
    moduleFilter?: string,
  ): Promise<ApiResponse<{ readonly active: readonly AlertStripItem[]; readonly generated_at: string }>> {
    const auth = authorize(actor, "incidents:read");
    if (!auth.allowed) return { status: 403, error: auth.reason };

    const [incidents, rules] = await Promise.all([
      this.store.listIncidents(),
      this.store.listRules(),
    ]);
    const ruleMap = new Map(rules.map((r) => [r.id, r]));
    const active: AlertStripItem[] = [];

    for (const inc of incidents) {
      if (!ACTIVE_STRIP_STATES.has(inc.state)) continue;
      const rule = ruleMap.get(inc.rule_id);
      if (!rule) continue;
      if (moduleFilter && rule.module !== moduleFilter) continue;
      active.push({
        id: inc.id,
        rule_id: inc.rule_id,
        rule_name: rule.name,
        module: rule.module,
        scope: inc.scope,
        state: inc.state,
        severity: inc.severity,
        opened_at: inc.opened_at,
        acknowledged_at: inc.acknowledged_at,
        data_stale: inc.data_stale,
      });
    }

    return {
      status: 200,
      data: { active, generated_at: new Date().toISOString() },
    };
  }

  async getSummary(
    actor: Actor,
    schedulerHealth?: SchedulerHealthState,
  ): Promise<
    ApiResponse<{
      readonly active_incidents: number;
      readonly rules_total: number;
      readonly rules_enabled: number;
      readonly rules_unavailable: number;
      readonly outbox_counts: Record<string, number>;
      readonly scheduler: SchedulerHealthState | null;
    }>
  > {
    const auth = authorize(actor, "incidents:read");
    if (!auth.allowed) return { status: 403, error: auth.reason };

    const [incidents, rules, outbox] = await Promise.all([
      this.store.listIncidents(),
      this.store.listRules(),
      this.store.listOutbox(),
    ]);

    const outboxCounts: Record<string, number> = {};
    for (const row of outbox) {
      outboxCounts[row.state] = (outboxCounts[row.state] ?? 0) + 1;
    }

    return {
      status: 200,
      data: {
        active_incidents: incidents.filter((i) => ACTIVE_STRIP_STATES.has(i.state)).length,
        rules_total: rules.length,
        rules_enabled: rules.filter((r) => r.enabled).length,
        rules_unavailable: rules.filter((r) => !r.data_available).length,
        outbox_counts: outboxCounts,
        scheduler: schedulerHealth ?? null,
      },
    };
  }

  async listRules(actor: Actor): Promise<ApiResponse<readonly AlertRule[]>> {
    const auth = authorize(actor, "rules:read");
    if (!auth.allowed) return { status: 403, error: auth.reason };
    return { status: 200, data: await this.store.listRules() };
  }

  async listRoutes(actor: Actor): Promise<ApiResponse<readonly NotificationRoute[]>> {
    const auth = authorize(actor, "deliveries:read");
    if (!auth.allowed) return { status: 403, error: auth.reason };
    return { status: 200, data: await this.store.listRoutes() };
  }

  async listDeliveries(actor: Actor): Promise<
    ApiResponse<{
      readonly outbox: readonly OutboxRecord[];
      readonly logs: readonly NotificationLogEntry[];
    }>
  > {
    const auth = authorize(actor, "deliveries:read");
    if (!auth.allowed) return { status: 403, error: auth.reason };
    const [outbox, logs] = await Promise.all([
      this.store.listOutbox(),
      this.store.listNotificationLogs(),
    ]);
    return { status: 200, data: { outbox, logs } };
  }

  async listAuditLogs(actor: Actor): Promise<ApiResponse<readonly AuditLogEntry[]>> {
    const auth = authorize(actor, "deliveries:read");
    if (!auth.allowed) return { status: 403, error: auth.reason };
    return { status: 200, data: await this.store.listAuditLogs() };
  }

  async dryRunRule(args: {
    readonly actor: Actor;
    readonly ruleId: string;
    readonly snapshotInput: MetricSnapshotInput;
    readonly nowIso: string;
  }): Promise<ApiResponse<EvaluationOutcome>> {
    const auth = authorize(args.actor, "rules:dry_run");
    if (!auth.allowed) return { status: 403, error: auth.reason };

    const validated = evaluateDataQuality(args.snapshotInput, {
      nowMs: Date.parse(args.nowIso),
      maxAgeSec: 1800,
    });
    if (validated.quality_status === "INVALID") {
      return { status: 400, error: `invalid_snapshot:${validated.quality_reasons.join(",")}` };
    }

    const outcome = await evaluateRule({
      store: this.store,
      ruleId: args.ruleId,
      snapshot: validated,
      nowIso: args.nowIso,
      forceDryRun: true,
    });
    return { status: 200, data: outcome };
  }

  async testSandboxRoute(args: {
    readonly actor: Actor;
    readonly routeId: string;
    readonly nowIso: string;
  }): Promise<ApiResponse<{ readonly route_id: string; readonly result: ProviderSendResult }>> {
    const auth = authorize(args.actor, "routes:test");
    if (!auth.allowed) return { status: 403, error: auth.reason };

    const route = await this.store.getRouteById(args.routeId);
    if (!route) return { status: 404, error: "route_not_found" };
    if (!route.sandbox) {
      return { status: 403, error: "route_test_requires_sandbox_route" };
    }
    if (!route.enabled) {
      return { status: 409, error: "route_disabled" };
    }
    if (!this.adapter) {
      return { status: 409, error: "provider_adapter_not_configured" };
    }

    const testPayload: OutboundPayload = {
      text: `[NYFlow Monitor | SANDBOX TEST]\nทดสอบการส่งข้อความไปยังกลุ่ม Sandbox (${route.destination_ref})\nเวลา: ${args.nowIso}`,
      module: "MONITOR",
      severity: "INFO",
      incident_id: `sandbox-test-${randomUUID().slice(0, 8)}`,
      event_type: "OPENED",
      dry_run: true,
    };
    const privacy = validateOutboundPayload(testPayload);
    if (!privacy.ok) {
      return { status: 400, error: `privacy_blocked:${privacy.reason}` };
    }

    const result = await this.adapter.send({
      payload: testPayload,
      routeId: route.id,
      idempotencyKey: `route-test:${route.id}:${randomUUID()}`,
    });

    await this.store.appendAuditLog({
      actor_id: args.actor.id,
      actor_role: args.actor.role,
      action: "route.sandbox_test",
      entity: `route:${route.id}`,
      redacted_before_after: { outcome: result.kind, sandbox: route.sandbox },
      created_at: args.nowIso,
    });

    return { status: 200, data: { route_id: route.id, result } };
  }

  async acknowledgeIncident(args: {
    readonly actor: Actor;
    readonly incidentId: string;
    readonly actionNote: string;
    readonly nowIso: string;
  }): Promise<ApiResponse<AlertIncident>> {
    const inc = await this.store.getIncidentById(args.incidentId);
    if (!inc) return { status: 404, error: "incident_not_found" };

    const auth = authorize(args.actor, "incidents:ack", inc.scope);
    if (!auth.allowed) return { status: 403, error: auth.reason };
    if (!args.actionNote.trim()) return { status: 400, error: "action_note_required" };
    if (inc.state !== "OPEN" && inc.state !== "ACKNOWLEDGED") {
      return { status: 409, error: `cannot_ack_in_state_${inc.state}` };
    }

    // PRD FR-03: ACK confirms awareness; it does NOT resolve or close the incident.
    const updated: AlertIncident = {
      ...inc,
      state: "ACKNOWLEDGED",
      acknowledged_at: inc.acknowledged_at ?? args.nowIso,
    };
    await this.store.upsertIncident(updated);
    await this.store.appendAcknowledgement({
      incidentId: inc.id,
      actorId: args.actor.id,
      actionNote: args.actionNote.trim(),
      createdAt: args.nowIso,
    });
    await this.store.appendAuditLog({
      actor_id: args.actor.id,
      actor_role: args.actor.role,
      action: "incident.ack",
      entity: `incident:${inc.id}`,
      redacted_before_after: {
        before: { state: inc.state },
        after: { state: updated.state },
      },
      created_at: args.nowIso,
    });
    return { status: 200, data: updated };
  }

  async resolveIncidentManually(args: {
    readonly actor: Actor;
    readonly incidentId: string;
    readonly reason: string;
    readonly nowIso: string;
  }): Promise<ApiResponse<AlertIncident>> {
    const auth = authorize(args.actor, "incidents:resolve");
    if (!auth.allowed) return { status: 403, error: auth.reason };
    if (!args.reason.trim()) return { status: 400, error: "resolution_reason_required" };

    const inc = await this.store.getIncidentById(args.incidentId);
    if (!inc) return { status: 404, error: "incident_not_found" };

    // PRD FR-03: Manual closure requires explicit reason + audit; never disguised as automatic recovery.
    const updated: AlertIncident = {
      ...inc,
      state: "RESOLVED",
      resolved_at: args.nowIso,
      resolution_reason: `manual:${args.reason.trim()}`,
    };
    await this.store.upsertIncident(updated);
    await this.store.appendAuditLog({
      actor_id: args.actor.id,
      actor_role: args.actor.role,
      action: "incident.manual_resolve",
      entity: `incident:${inc.id}`,
      redacted_before_after: {
        before: { state: inc.state },
        after: { state: updated.state, resolution_reason: updated.resolution_reason },
      },
      created_at: args.nowIso,
    });
    return { status: 200, data: updated };
  }

  async updateRule(args: {
    readonly actor: Actor;
    readonly ruleId: string;
    readonly expectedRevision: number;
    readonly patch: {
      readonly threshold?: number | null | undefined;
      readonly recovery_threshold?: number | null | undefined;
      readonly enabled?: boolean | undefined;
      readonly dry_run?: boolean | undefined;
      readonly cooldown_sec?: number | undefined;
    };
    /** Optional human reason recorded in the audit trail (console requires it when disabling a rule). */
    readonly changeReason?: string | undefined;
    readonly nowIso: string;
  }): Promise<ApiResponse<AlertRule>> {
    const auth = authorize(args.actor, "rules:write");
    if (!auth.allowed) return { status: 403, error: auth.reason };

    const existing = await this.store.getRule(args.ruleId);
    if (!existing) return { status: 404, error: "rule_not_found" };
    if (args.patch.enabled && !existing.data_available) {
      return { status: 409, error: "cannot_enable_rule_with_unavailable_data" };
    }

    const next: AlertRule = {
      ...existing,
      threshold: args.patch.threshold !== undefined ? args.patch.threshold : existing.threshold,
      recovery_threshold:
        args.patch.recovery_threshold !== undefined
          ? args.patch.recovery_threshold
          : existing.recovery_threshold,
      enabled: args.patch.enabled !== undefined ? args.patch.enabled : existing.enabled,
      dry_run: args.patch.dry_run !== undefined ? args.patch.dry_run : existing.dry_run,
      cooldown_sec:
        args.patch.cooldown_sec !== undefined ? args.patch.cooldown_sec : existing.cooldown_sec,
      revision: existing.revision + 1,
    };
    const saved = await this.store.saveRule(next, args.expectedRevision);
    if (!saved) return { status: 409, error: "rule_revision_conflict" };

    await this.store.appendAuditLog({
      actor_id: args.actor.id,
      actor_role: args.actor.role,
      action: "rule.update",
      entity: `rule:${existing.id}`,
      redacted_before_after: redactSecrets({
        before: existing as unknown as Record<string, unknown>,
        after: next as unknown as Record<string, unknown>,
        ...(args.changeReason ? { change_reason: args.changeReason } : {}),
      }),
      created_at: args.nowIso,
    });
    return { status: 200, data: next };
  }

  async retryDelivery(args: {
    readonly actor: Actor;
    readonly outboxId: string;
    readonly nowIso: string;
  }): Promise<ApiResponse<OutboxRecord>> {
    const auth = authorize(args.actor, "deliveries:retry");
    if (!auth.allowed) return { status: 403, error: auth.reason };

    const rec = await this.store.getOutboxById(args.outboxId);
    if (!rec) return { status: 404, error: "outbox_not_found" };
    if (rec.state !== "DEAD_LETTER" && rec.state !== "UNKNOWN") {
      return { status: 409, error: `cannot_retry_in_state_${rec.state}` };
    }

    await this.store.updateOutboxState({
      id: rec.id,
      state: "RETRY_WAIT",
      attempts: rec.attempts,
      nextAttemptAt: args.nowIso,
      leaseUntil: null,
      leaseOwner: null,
    });
    const updated = await this.store.getOutboxById(rec.id);
    if (!updated) return { status: 404, error: "outbox_not_found" };

    await this.store.appendAuditLog({
      actor_id: args.actor.id,
      actor_role: args.actor.role,
      action: "delivery.manual_retry",
      entity: `outbox:${rec.id}`,
      redacted_before_after: {
        before: { state: rec.state },
        after: { state: updated.state },
      },
      created_at: args.nowIso,
    });
    return { status: 200, data: updated };
  }
}
