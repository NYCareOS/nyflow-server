import { randomUUID } from "node:crypto";
import type {
  AlertEvent,
  AlertIncident,
  AlertRule,
  Comparator,
  EventType,
  NotifyLogger,
  OutboxRecord,
  OutboundPayload,
  ValidatedMetricSnapshot,
} from "./types.js";
import { noopLogger } from "./types.js";
import { validateOutboundPayload } from "./privacy.js";
import type { NotifyStore } from "./store.js";
import { renderAlertMessage } from "./templates.js";

export type EvaluationOutcome =
  | { readonly kind: "skipped"; readonly reason: string }
  | { readonly kind: "dry_run"; readonly wouldEmit: EventType | null; readonly nextState: AlertIncident["state"] }
  | {
      readonly kind: "evaluated";
      readonly incident: AlertIncident | null;
      readonly emittedEvent: EventType | null;
      readonly enqueuedOutboxCount: number;
    };

function isBreached(comparator: Comparator, value: number, threshold: number): boolean {
  switch (comparator) {
    case "GT":
      return value > threshold;
    case "GTE":
      return value >= threshold;
    case "LT":
      return value < threshold;
    case "LTE":
      return value <= threshold;
    case "EQ":
      return value === threshold;
    case "SCHEDULE":
      return false;
    default: {
      const _exhaustive: never = comparator;
      return _exhaustive;
    }
  }
}

function isRecovered(comparator: Comparator, value: number, recoveryThreshold: number): boolean {
  switch (comparator) {
    case "GT":
      return value <= recoveryThreshold;
    case "GTE":
      return value < recoveryThreshold;
    case "LT":
      return value >= recoveryThreshold;
    case "LTE":
      return value > recoveryThreshold;
    case "EQ":
      return value !== recoveryThreshold;
    case "SCHEDULE":
      return false;
    default: {
      const _exhaustive: never = comparator;
      return _exhaustive;
    }
  }
}

function formatAlertText(args: {
  readonly rule: AlertRule;
  readonly incidentId: string;
  readonly eventType: EventType;
  readonly snapshot: ValidatedMetricSnapshot;
  readonly openedAtIso?: string | null;
}): string {
  return renderAlertMessage({
    rule: args.rule,
    incidentId: args.incidentId,
    eventType: args.eventType,
    snapshot: args.snapshot,
    openedAtIso: args.openedAtIso,
  });
}

/**
 * FR-02 & FR-03: Evaluates a validated metric snapshot against one versioned rule.
 * Enforces persistence, hysteresis, recovery duration, cooldown, stale-is-not-recovery,
 * dry-run safety, and transactional incident+event+outbox commits.
 */
export async function evaluateRule(args: {
  readonly store: NotifyStore;
  readonly ruleId: string;
  readonly snapshot: ValidatedMetricSnapshot;
  readonly nowIso: string;
  readonly forceDryRun?: boolean;
  readonly logger?: NotifyLogger;
}): Promise<EvaluationOutcome> {
  const logger = args.logger ?? noopLogger;
  const rule = await args.store.getRule(args.ruleId);
  if (!rule) return { kind: "skipped", reason: "rule_not_found" };
  if (!rule.data_available) {
    return { kind: "skipped", reason: `data_unavailable:${rule.unavailable_reason ?? "unspecified"}` };
  }
  const dryRun = Boolean(args.forceDryRun || rule.dry_run);
  if (!rule.enabled && !args.forceDryRun) {
    return { kind: "skipped", reason: "rule_disabled" };
  }
  if (rule.comparator === "SCHEDULE" || rule.threshold === null) {
    return { kind: "skipped", reason: "rule_is_schedule_only" };
  }
  const threshold = rule.threshold;

  const lockKey = `${rule.id}:${args.snapshot.scope}`;
  return args.store.withScopeLock(lockKey, async () => {
    const nowMs = Date.parse(args.nowIso);
    const active = await args.store.getActiveIncident(rule.id, args.snapshot.scope);

    // FR-01 & FR-03: Missing / STALE / INVALID / UNAVAILABLE is NEVER recovery.
    if (args.snapshot.quality_status !== "VALID" || args.snapshot.value === null) {
      if (active && !dryRun) {
        const markedStale: AlertIncident = { ...active, data_stale: true };
        await args.store.upsertIncident(markedStale);
        logger.warn("incident_marked_stale", {
          incident_id: active.id,
          rule_id: rule.id,
          quality: args.snapshot.quality_status,
        });
        return {
          kind: "evaluated",
          incident: markedStale,
          emittedEvent: null,
          enqueuedOutboxCount: 0,
        };
      }
      return { kind: "skipped", reason: `quality_${args.snapshot.quality_status}` };
    }

    const value = args.snapshot.value;
    const breached = isBreached(rule.comparator, value, threshold);
    const recThreshold = rule.recovery_threshold ?? threshold;
    const recovered = isRecovered(rule.comparator, value, recThreshold);

    // Case 1: No active incident yet
    if (!active) {
      if (!breached) {
        return dryRun
          ? { kind: "dry_run", wouldEmit: null, nextState: "NORMAL" }
          : { kind: "evaluated", incident: null, emittedEvent: null, enqueuedOutboxCount: 0 };
      }

      const opensImmediately = rule.persistence_sec === 0;
      const newIncident: AlertIncident = {
        id: randomUUID(),
        rule_id: rule.id,
        scope: args.snapshot.scope,
        state: opensImmediately ? "OPEN" : "PENDING",
        severity: rule.severity,
        breach_started_at: args.nowIso,
        opened_at: opensImmediately ? args.nowIso : null,
        acknowledged_at: null,
        recovery_started_at: null,
        resolved_at: null,
        resolution_reason: null,
        last_valid_observed_at: args.snapshot.observed_at,
        last_notified_at: opensImmediately ? args.nowIso : null,
        data_stale: false,
      };

      if (dryRun) {
        return {
          kind: "dry_run",
          wouldEmit: opensImmediately ? "OPENED" : null,
          nextState: newIncident.state,
        };
      }

      if (!opensImmediately) {
        await args.store.upsertIncident(newIncident);
        return {
          kind: "evaluated",
          incident: newIncident,
          emittedEvent: null,
          enqueuedOutboxCount: 0,
        };
      }

      return commitWithNotification({
        store: args.store,
        rule,
        incident: newIncident,
        eventType: "OPENED",
        dedupKey: `${newIncident.id}:OPENED`,
        snapshot: args.snapshot,
        nowIso: args.nowIso,
        logger,
      });
    }

    // Case 2: Active incident exists — update last_valid_observed_at and clear stale flag
    const base: AlertIncident = {
      ...active,
      last_valid_observed_at: args.snapshot.observed_at,
      data_stale: false,
    };

    switch (base.state) {
      case "PENDING": {
        if (!breached) {
          const cleared: AlertIncident = { ...base, state: "RESOLVED", resolved_at: args.nowIso, resolution_reason: "cleared_before_persistence" };
          if (dryRun) return { kind: "dry_run", wouldEmit: null, nextState: "NORMAL" };
          await args.store.upsertIncident(cleared);
          return { kind: "evaluated", incident: cleared, emittedEvent: null, enqueuedOutboxCount: 0 };
        }
        const elapsedSec =
          base.breach_started_at !== null
            ? (nowMs - Date.parse(base.breach_started_at)) / 1000
            : 0;
        if (elapsedSec >= rule.persistence_sec) {
          const opened: AlertIncident = {
            ...base,
            state: "OPEN",
            opened_at: args.nowIso,
            last_notified_at: args.nowIso,
          };
          if (dryRun) return { kind: "dry_run", wouldEmit: "OPENED", nextState: "OPEN" };
          return commitWithNotification({
            store: args.store,
            rule,
            incident: opened,
            eventType: "OPENED",
            dedupKey: `${opened.id}:OPENED`,
            snapshot: args.snapshot,
            nowIso: args.nowIso,
            logger,
          });
        }
        if (dryRun) return { kind: "dry_run", wouldEmit: null, nextState: "PENDING" };
        await args.store.upsertIncident(base);
        return { kind: "evaluated", incident: base, emittedEvent: null, enqueuedOutboxCount: 0 };
      }

      case "OPEN":
      case "ACKNOWLEDGED": {
        if (recovered) {
          const resolvesImmediately = rule.recovery_sec === 0;
          const nextInc: AlertIncident = {
            ...base,
            state: resolvesImmediately ? "RESOLVED" : "RECOVERY_PENDING",
            recovery_started_at: args.nowIso,
            resolved_at: resolvesImmediately ? args.nowIso : null,
            resolution_reason: resolvesImmediately ? "automatic_recovery" : null,
          };
          if (dryRun) {
            return {
              kind: "dry_run",
              wouldEmit: resolvesImmediately ? "RECOVERY" : null,
              nextState: nextInc.state,
            };
          }
          if (!resolvesImmediately) {
            await args.store.upsertIncident(nextInc);
            return { kind: "evaluated", incident: nextInc, emittedEvent: null, enqueuedOutboxCount: 0 };
          }
          return commitWithNotification({
            store: args.store,
            rule,
            incident: nextInc,
            eventType: "RECOVERY",
            dedupKey: `${nextInc.id}:RECOVERY`,
            snapshot: args.snapshot,
            nowIso: args.nowIso,
            logger,
          });
        }

        // Still breaching (or in hysteresis band): check reminder cooldown only while OPEN
        if (
          base.state === "OPEN" &&
          breached &&
          rule.cooldown_sec > 0 &&
          base.last_notified_at !== null &&
          (nowMs - Date.parse(base.last_notified_at)) / 1000 >= rule.cooldown_sec
        ) {
          const bucket = Math.floor(nowMs / (rule.cooldown_sec * 1000));
          const reminded: AlertIncident = { ...base, last_notified_at: args.nowIso };
          if (dryRun) return { kind: "dry_run", wouldEmit: "REMINDER", nextState: "OPEN" };
          return commitWithNotification({
            store: args.store,
            rule,
            incident: reminded,
            eventType: "REMINDER",
            dedupKey: `${reminded.id}:REMINDER:${bucket}`,
            snapshot: args.snapshot,
            nowIso: args.nowIso,
            logger,
          });
        }

        if (dryRun) return { kind: "dry_run", wouldEmit: null, nextState: base.state };
        await args.store.upsertIncident(base);
        return { kind: "evaluated", incident: base, emittedEvent: null, enqueuedOutboxCount: 0 };
      }

      case "RECOVERY_PENDING": {
        if (!recovered) {
          // Condition returned before recovery_sec elapsed -> back to OPEN (or ACKNOWLEDGED if already ACKed)
          const reopened: AlertIncident = {
            ...base,
            state: base.acknowledged_at ? "ACKNOWLEDGED" : "OPEN",
            recovery_started_at: null,
          };
          if (dryRun) return { kind: "dry_run", wouldEmit: null, nextState: reopened.state };
          await args.store.upsertIncident(reopened);
          return { kind: "evaluated", incident: reopened, emittedEvent: null, enqueuedOutboxCount: 0 };
        }
        const recElapsedSec =
          base.recovery_started_at !== null
            ? (nowMs - Date.parse(base.recovery_started_at)) / 1000
            : 0;
        if (recElapsedSec >= rule.recovery_sec) {
          const resolved: AlertIncident = {
            ...base,
            state: "RESOLVED",
            resolved_at: args.nowIso,
            resolution_reason: "automatic_recovery",
          };
          if (dryRun) return { kind: "dry_run", wouldEmit: "RECOVERY", nextState: "RESOLVED" };
          return commitWithNotification({
            store: args.store,
            rule,
            incident: resolved,
            eventType: "RECOVERY",
            dedupKey: `${resolved.id}:RECOVERY`,
            snapshot: args.snapshot,
            nowIso: args.nowIso,
            logger,
          });
        }
        if (dryRun) return { kind: "dry_run", wouldEmit: null, nextState: "RECOVERY_PENDING" };
        await args.store.upsertIncident(base);
        return { kind: "evaluated", incident: base, emittedEvent: null, enqueuedOutboxCount: 0 };
      }

      case "NORMAL":
      case "RESOLVED":
        return { kind: "evaluated", incident: base, emittedEvent: null, enqueuedOutboxCount: 0 };

      default: {
        const _exhaustive: never = base.state;
        return _exhaustive;
      }
    }
  });
}

/**
 * Scheduled daily report (e.g., INS-001 at 08:00 Asia/Bangkok).
 * Uses unique period key (ruleId + localDate + route) so scheduler restarts never duplicate.
 */
export async function emitScheduledReport(args: {
  readonly store: NotifyStore;
  readonly ruleId: string;
  readonly localPeriodKey: string; // e.g. "2026-12-21" in Asia/Bangkok
  readonly text: string;
  readonly nowIso: string;
  readonly forceDryRun?: boolean;
}): Promise<{ readonly emitted: boolean; readonly outboxCount: number; readonly reason?: string }> {
  const rule = await args.store.getRule(args.ruleId);
  if (!rule) return { emitted: false, outboxCount: 0, reason: "rule_not_found" };
  if (!rule.enabled && !args.forceDryRun) {
    return { emitted: false, outboxCount: 0, reason: "rule_disabled" };
  }
  const dryRun = Boolean(args.forceDryRun || rule.dry_run);
  const incidentId = randomUUID();
  const payload: OutboundPayload = {
    text: args.text,
    module: rule.module,
    severity: rule.severity,
    incident_id: incidentId,
    event_type: "OPENED",
    dry_run: dryRun,
  };
  const check = validateOutboundPayload(payload);
  if (!check.ok) {
    return { emitted: false, outboxCount: 0, reason: `privacy_blocked:${check.reason}` };
  }
  if (dryRun) {
    return { emitted: false, outboxCount: 0, reason: "dry_run" };
  }

  return args.store.withScopeLock(`schedule:${rule.id}:${args.localPeriodKey}`, async () => {
    const routes = await args.store.listRoutesForUnit(rule.scope, rule.severity);
    const incident: AlertIncident = {
      id: incidentId,
      rule_id: rule.id,
      scope: rule.scope,
      state: "RESOLVED",
      severity: rule.severity,
      breach_started_at: args.nowIso,
      opened_at: args.nowIso,
      acknowledged_at: null,
      recovery_started_at: null,
      resolved_at: args.nowIso,
      resolution_reason: "scheduled_report",
      last_valid_observed_at: args.nowIso,
      last_notified_at: args.nowIso,
      data_stale: false,
    };
    const eventId = randomUUID();
    const event: AlertEvent = {
      id: eventId,
      incident_id: incidentId,
      event_type: "OPENED",
      metric_snapshot_ref: { period: args.localPeriodKey },
      rule_revision: rule.revision,
      dedup_key: `schedule:${rule.id}:${args.localPeriodKey}`,
      created_at: args.nowIso,
    };
    const outboxItems: OutboxRecord[] = routes.map((r) => ({
      id: randomUUID(),
      event_id: eventId,
      route_id: r.id,
      payload,
      idempotency_key: `schedule:${rule.id}:${args.localPeriodKey}:${r.id}`,
      state: "PENDING",
      attempts: 0,
      next_attempt_at: args.nowIso,
      lease_until: null,
      lease_owner: null,
    }));
    const res = await args.store.commitIncidentTransition({ incident, event, outboxItems });
    return { emitted: res.eventInserted, outboxCount: res.outboxInsertedCount };
  });
}

async function commitWithNotification(args: {
  readonly store: NotifyStore;
  readonly rule: AlertRule;
  readonly incident: AlertIncident;
  readonly eventType: EventType;
  readonly dedupKey: string;
  readonly snapshot: ValidatedMetricSnapshot;
  readonly nowIso: string;
  readonly logger: NotifyLogger;
}): Promise<EvaluationOutcome> {
  const routes = await args.store.listRoutesForUnit(args.incident.scope, args.rule.severity);
  const eventId = randomUUID();
  const payload: OutboundPayload = {
    text: formatAlertText({
      rule: args.rule,
      incidentId: args.incident.id,
      eventType: args.eventType,
      snapshot: args.snapshot,
      openedAtIso: args.incident.opened_at,
    }),
    module: args.rule.module,
    severity: args.rule.severity,
    incident_id: args.incident.id,
    event_type: args.eventType,
    dry_run: false,
  };

  const privacy = validateOutboundPayload(payload);
  if (!privacy.ok) {
    args.logger.error("outbound_privacy_blocked", {
      rule_id: args.rule.id,
      reason: privacy.reason,
    });
    throw new Error(`outbound_privacy_blocked:${privacy.reason}`);
  }

  const event: AlertEvent = {
    id: eventId,
    incident_id: args.incident.id,
    event_type: args.eventType,
    metric_snapshot_ref: {
      metric_key: args.snapshot.metric_key,
      value: args.snapshot.value,
      unit: args.snapshot.unit,
      quality: args.snapshot.quality_status,
      observed_at: args.snapshot.observed_at,
    },
    rule_revision: args.rule.revision,
    dedup_key: args.dedupKey,
    created_at: args.nowIso,
  };

  const outboxItems: OutboxRecord[] = routes.map((route) => ({
    id: randomUUID(),
    event_id: eventId,
    route_id: route.id,
    payload,
    idempotency_key: `${args.dedupKey}:${route.id}`,
    state: "PENDING",
    attempts: 0,
    next_attempt_at: args.nowIso,
    lease_until: null,
    lease_owner: null,
  }));

  const res = await args.store.commitIncidentTransition({
    incident: args.incident,
    event,
    outboxItems,
  });

  return {
    kind: "evaluated",
    incident: args.incident,
    emittedEvent: res.eventInserted ? args.eventType : null,
    enqueuedOutboxCount: res.outboxInsertedCount,
  };
}
