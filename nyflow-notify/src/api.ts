import { randomUUID } from "node:crypto";
import { SeveritySchema } from "./types.js";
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
  SendingControl,
} from "./types.js";
import { authorize } from "./rbac.js";
import { redactSecrets, validateOutboundPayload } from "./privacy.js";
import { evaluateDataQuality } from "./qualityGate.js";
import { evaluateRule, incidentLockKey, validateRuleThresholds, type EvaluationOutcome } from "./ruleEngine.js";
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
  readonly delivery_problem: AlertIncident["delivery_problem"];
}

const ACTIVE_STRIP_STATES = new Set<AlertIncident["state"]>([
  "OPEN",
  "ACKNOWLEDGED",
  "RECOVERY_PENDING",
]);

interface AlertStrip {
  readonly active: readonly AlertStripItem[];
  readonly trial_count: number;
  readonly generated_at: string;
}

const DASHBOARD_RULES = new Set(["INS-001", "INS-002", "JRN-001", "JRN-002", "MON-001"]);

// Explicit projection: operational IDs, dates, scopes and free text stay inside Notify.
function dashboardItem(item: AlertStripItem) {
  const problem = item.delivery_problem;
  return {
    rule_id: DASHBOARD_RULES.has(item.rule_id) ? item.rule_id : "OTHER",
    severity: SeveritySchema.parse(item.severity),
    state: item.state,
    data_stale: item.data_stale === true,
    delivery_problem: problem === "privacy_blocked" || problem === "no_route" ? problem : null,
  };
}

/**
 * Section 10: Internal API service handlers with server-side RBAC,
 * revision conflict checking, dry-run evaluation, sandbox route testing,
 * shared alert-strip projection, and redacted audit trails.
 */
/** `last_notified_value` may be an exact bed count, which only the rule engine may see. */
function publicIncident(inc: AlertIncident): AlertIncident {
  const { last_notified_value: _internal, ...rest } = inc;
  return rest;
}

export class NotifyApiService {
  constructor(
    private readonly store: NotifyStore,
    private readonly adapter?: ProviderAdapter,
  ) {}

  async listIncidents(
    actor: Actor,
    filter?: IncidentFilter,
  ): Promise<ApiResponse<readonly (AlertIncident & { readonly acknowledged_by: string | null })[]>> {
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
    const acked = filtered.filter((i) => i.acknowledged_at).map((i) => i.id);
    const first = new Map<string, string>();
    for (const a of await this.store.listAcknowledgements(acked)) {
      if (!first.has(a.incident_id)) first.set(a.incident_id, a.actor_id);
    }
    return { status: 200, data: filtered.map((i) => ({ ...publicIncident(i), acknowledged_by: first.get(i.id) ?? null })) };
  }

  async getAlertStrip(
    actor: Actor,
    moduleFilter?: string,
  ): Promise<ApiResponse<AlertStrip>> {
    const result = await this.readAlertStrip(actor, moduleFilter);
    if (result.status !== 200) return result;
    return { status: 200, data: result.data.strip };
  }

  async getDashboardStrip(degraded: boolean) {
    const result = await this.readAlertStrip({ id: "insight-dashboard", role: "EXECUTIVE" });
    if (result.status !== 200) return result;
    const { strip, rules } = result.data;
    const monitored = rules.filter((r) =>
      r.enabled && r.data_available && r.comparator !== "SCHEDULE" && r.id !== "INS-001"
    );
    const sending = await this.store.getSendingControl();
    return {
      status: 200,
      data: {
        active: strip.active.map(dashboardItem),
        trial_count: strip.trial_count,
        generated_at: strip.generated_at,
        sending_paused: sending.paused === true,
        degraded,
        monitoring: monitored.length === 0 ? "off" : monitored.every((r) => r.dry_run) ? "trial" : "live",
      },
    } as const;
  }

  private async readAlertStrip(
    actor: Actor,
    moduleFilter?: string,
  ): Promise<ApiResponse<{ strip: AlertStrip; rules: readonly AlertRule[] }>> {
    const auth = authorize(actor, "incidents:read");
    if (!auth.allowed) return { status: 403, error: auth.reason };

    const [incidents, rules] = await Promise.all([
      this.store.listIncidents("active"),
      this.store.listRules(),
    ]);
    const ruleMap = new Map(rules.map((r) => [r.id, r]));
    const active: AlertStripItem[] = [];
    let trialCount = 0;

    for (const inc of incidents) {
      if (!ACTIVE_STRIP_STATES.has(inc.state)) continue;
      const rule = ruleMap.get(inc.rule_id);
      if (!rule) continue;
      if (moduleFilter && rule.module !== moduleFilter) continue;
      if (inc.trial) {
        trialCount += 1; // nobody was told, so it must not look like a real alarm
        continue;
      }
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
        delivery_problem: inc.delivery_problem ?? null,
      });
    }

    return {
      status: 200,
      data: { strip: { active, trial_count: trialCount, generated_at: new Date().toISOString() }, rules },
    };
  }

  async getSummary(
    actor: Actor,
    schedulerHealth?: SchedulerHealthState,
  ): Promise<
    ApiResponse<{
      readonly active_incidents: number;
      /** Open in trial mode: recorded only, nobody was told. */
      readonly trial_active: number;
      readonly rules_total: number;
      readonly rules_enabled: number;
      readonly rules_unavailable: number;
      readonly outbox_counts: Record<string, number>;
      readonly outbox_held: number;
      readonly sending: SendingControl;
      readonly scheduler: SchedulerHealthState | null;
    }>
  > {
    const auth = authorize(actor, "incidents:read");
    if (!auth.allowed) return { status: 403, error: auth.reason };

    const [incidents, rules, outbox, sending] = await Promise.all([
      this.store.listIncidents(),
      this.store.listRules(),
      this.store.listOutbox(),
      this.store.getSendingControl(),
    ]);

    const outboxCounts: Record<string, number> = {};
    for (const row of outbox) {
      outboxCounts[row.state] = (outboxCounts[row.state] ?? 0) + 1;
    }

    return {
      status: 200,
      data: {
        active_incidents: incidents.filter((i) => ACTIVE_STRIP_STATES.has(i.state) && !i.trial).length,
        trial_active: incidents.filter((i) => ACTIVE_STRIP_STATES.has(i.state) && i.trial).length,
        rules_total: rules.length,
        rules_enabled: rules.filter((r) => r.enabled).length,
        rules_unavailable: rules.filter((r) => !r.data_available).length,
        outbox_counts: outboxCounts,
        outbox_held: outbox.filter((o) => o.hold_reason).length,
        sending,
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
    if (route.channel_enabled === false) {
      return { status: 409, error: "channel_disabled" };
    }
    if ((await this.store.getSendingControl()).paused) {
      return { status: 409, error: "sending_paused" };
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
    const found = await this.store.getIncidentById(args.incidentId);
    if (!found) return { status: 404, error: "incident_not_found" };

    const auth = authorize(args.actor, "incidents:ack", found.scope);
    if (!auth.allowed) return { status: 403, error: auth.reason };
    if (!args.actionNote.trim()) return { status: 400, error: "action_note_required" };
    // Same lock as incoming samples, then read again: the incident may have closed in the meantime.
    return this.store.withScopeLock(incidentLockKey(found.rule_id, found.scope), async () => {
      const inc = await this.store.getIncidentById(args.incidentId);
      if (!inc) return { status: 404, error: "incident_not_found" };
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
      return { status: 200, data: publicIncident(updated) };
    });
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

    const found = await this.store.getIncidentById(args.incidentId);
    if (!found) return { status: 404, error: "incident_not_found" };
    // Same lock as incoming samples, then read again: the incident may have closed in the meantime.
    return this.store.withScopeLock(incidentLockKey(found.rule_id, found.scope), async () => {
      const inc = await this.store.getIncidentById(args.incidentId);
      if (!inc) return { status: 404, error: "incident_not_found" };
      if (inc.state === "RESOLVED") return { status: 409, error: "incident_already_resolved" };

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
      return { status: 200, data: publicIncident(updated) };
    });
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

    const found = await this.store.getRule(args.ruleId);
    if (!found) return { status: 404, error: "rule_not_found" };
    return this.store.withScopeLock(incidentLockKey(found.id, found.scope), async () => {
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
      const invalid = validateRuleThresholds(next);
      if (invalid) return { status: 400, error: invalid };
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
    });
  }

  /** Sends a failed message again with the same key. Only for messages that surely did not arrive. */
  async retryDelivery(args: {
    readonly actor: Actor;
    readonly outboxId: string;
    readonly nowIso: string;
  }): Promise<ApiResponse<OutboxRecord>> {
    const auth = authorize(args.actor, "deliveries:retry");
    if (!auth.allowed) return { status: 403, error: auth.reason };
    return this.changeDelivery(args, "DEAD_LETTER", "cannot_retry_in_state", () => ({
      toState: "RETRY_WAIT",
      action: "delivery.manual_retry",
    }));
  }

  /**
   * Someone looked in the LINE group and says whether an UNKNOWN message arrived.
   * Arrived: close it. Did not arrive: queue it with a new key, because the relay remembers the old one.
   */
  async reconcileDelivery(args: {
    readonly actor: Actor;
    readonly outboxId: string;
    readonly delivered: boolean;
    readonly reason: string;
    readonly nowIso: string;
  }): Promise<ApiResponse<OutboxRecord>> {
    const auth = authorize(args.actor, "deliveries:reconcile");
    if (!auth.allowed) return { status: 403, error: auth.reason };
    const reason = args.reason.trim();
    if (!reason) return { status: 400, error: "reconcile_reason_required" };
    return this.changeDelivery(args, "UNKNOWN", "cannot_reconcile_in_state", (rec) => {
      if (args.delivered) {
        return {
          toState: "ACCEPTED_BY_PROVIDER",
          action: "delivery.confirmed_delivered",
          reason,
          log: {
            outbox_id: rec.id,
            attempt_no: Math.max(1, rec.attempts),
            outcome: "ACCEPTED",
            provider_ref: null,
            error_category: "operator_confirmed_delivered",
            attempted_at: args.nowIso,
          },
        };
      }
      const round = Number(/:r(\d+)$/.exec(rec.idempotency_key)?.[1] ?? 0) + 1;
      return {
        toState: "RETRY_WAIT",
        action: "delivery.confirmed_not_delivered",
        reason,
        newIdempotencyKey: `${rec.idempotency_key.replace(/:r\d+$/, "")}:r${round}`,
      };
    });
  }

  private async changeDelivery(
    args: { readonly actor: Actor; readonly outboxId: string; readonly nowIso: string },
    fromState: OutboxRecord["state"],
    wrongState: string,
    plan: (rec: OutboxRecord) => {
      readonly toState: OutboxRecord["state"];
      readonly action: string;
      readonly reason?: string;
      readonly newIdempotencyKey?: string;
      readonly log?: NotificationLogEntry;
    },
  ): Promise<ApiResponse<OutboxRecord>> {
    return this.store.withScopeLock(`outbox:${args.outboxId}`, async () => {
      const rec = await this.store.getOutboxById(args.outboxId);
      if (!rec) return { status: 404, error: "outbox_not_found" };
      if (rec.state !== fromState) return { status: 409, error: `${wrongState}_${rec.state}` };
      const { action, reason, ...move } = plan(rec);
      const updated = await this.store.moveOutbox({ id: rec.id, fromState, nowIso: args.nowIso, ...move });
      if (!updated) return { status: 409, error: "delivery_changed_meanwhile" };
      await this.store.appendAuditLog({
        actor_id: args.actor.id,
        actor_role: args.actor.role,
        action,
        entity: `outbox:${rec.id}`,
        redacted_before_after: redactSecrets({
          before: { state: rec.state },
          after: { state: updated.state },
          ...(reason ? { reason } : {}),
        }),
        created_at: args.nowIso,
      });
      return { status: 200, data: updated };
    });
  }

  /** Kill switch. Paused messages stay in the queue and go out after sending is turned on again. */
  async setSending(args: {
    readonly actor: Actor;
    readonly paused: boolean;
    readonly reason: string;
    readonly nowIso: string;
  }): Promise<ApiResponse<SendingControl>> {
    const auth = authorize(args.actor, "deliveries:pause");
    if (!auth.allowed) return { status: 403, error: auth.reason };
    const reason = args.reason.trim();
    if (!reason) return { status: 400, error: "pause_reason_required" };
    return this.store.withScopeLock("sending-control", async () => {
      const before = await this.store.getSendingControl();
      const next: SendingControl = {
        paused: args.paused,
        reason,
        changed_by: args.actor.id,
        changed_at: args.nowIso,
      };
      await this.store.setSendingControl(next);
      await this.store.appendAuditLog({
        actor_id: args.actor.id,
        actor_role: args.actor.role,
        action: args.paused ? "sending.pause" : "sending.resume",
        entity: "sending",
        redacted_before_after: redactSecrets({
          before: { paused: before.paused },
          after: { paused: next.paused },
          reason,
        }),
        created_at: args.nowIso,
      });
      return { status: 200, data: next };
    });
  }
}
