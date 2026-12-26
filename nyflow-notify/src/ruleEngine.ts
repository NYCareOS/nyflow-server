import { randomUUID } from "node:crypto";
import type {
  AlertEvent,
  AlertIncident,
  AlertRule,
  Comparator,
  DeliveryProblem,
  EventType,
  LineFlexMessage,
  NotifyLogger,
  OutboxRecord,
  OutboundPayload,
  ReminderReason,
  ValidatedMetricSnapshot,
} from "./types.js";
import { noopLogger } from "./types.js";
import { validateOutboundPayload } from "./privacy.js";
import type { NotifyStore } from "./store.js";
import { shownValue } from "./bedText.js";
import { renderAlertFlex, renderAlertMessage } from "./templates.js";
import { DEFAULT_POLICY, reminderDue, type NotifyPolicy } from "./policy.js";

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

/** Recovered = no longer breached AND at or past the recovery threshold on the safe side. */
function isRecovered(comparator: Comparator, value: number, threshold: number, recoveryThreshold: number): boolean {
  if (comparator === "SCHEDULE" || isBreached(comparator, value, threshold)) return false;
  switch (comparator) {
    case "GT":
    case "GTE":
      return value <= recoveryThreshold;
    case "LT":
    case "LTE":
      return value >= recoveryThreshold;
    case "EQ":
      return true;
    default: {
      const _exhaustive: never = comparator;
      return _exhaustive;
    }
  }
}

/** Checked before a rule is saved: a recovery threshold on the wrong side would flap or never close. */
export function validateRuleThresholds(
  rule: Pick<AlertRule, "comparator" | "threshold" | "recovery_threshold">,
): "threshold_required" | "recovery_threshold_inverted" | null {
  if (rule.comparator === "SCHEDULE") return null;
  if (rule.threshold === null) return "threshold_required";
  if (rule.recovery_threshold === null) return null;
  const up = rule.comparator === "GT" || rule.comparator === "GTE";
  const down = rule.comparator === "LT" || rule.comparator === "LTE";
  if ((up && rule.recovery_threshold > rule.threshold) || (down && rule.recovery_threshold < rule.threshold)) {
    return "recovery_threshold_inverted";
  }
  return null;
}

/** Same key for everything that changes an incident: samples, ACK, manual close and rule edits. */
export const incidentLockKey = (ruleId: string, scope: string): string => `${ruleId}:${scope}`;

/** Longest hole between two samples that still counts as one continuous stretch. */
const MAX_OBSERVATION_GAP_SEC = 900;

/**
 * No usable sample arrived for this rule. Marks its active incident as stale so the console does not
 * show an old value as current, and so persistence/recovery timers start over with the next sample.
 */
export async function markRuleStale(args: {
  readonly store: NotifyStore;
  readonly ruleId: string;
  readonly scope: string;
  readonly quality: string;
  readonly logger?: NotifyLogger;
}): Promise<AlertIncident | null> {
  return args.store.withScopeLock(incidentLockKey(args.ruleId, args.scope), async () => {
    const rule = await args.store.getRule(args.ruleId);
    if (!rule?.enabled) return null;
    const active = await args.store.getActiveIncident(args.ruleId, args.scope);
    if (!active) return null;
    const stale: AlertIncident = { ...active, data_stale: true };
    if (!active.data_stale) {
      await args.store.upsertIncident(stale);
      (args.logger ?? noopLogger).warn("incident_marked_stale", {
        incident_id: active.id,
        rule_id: args.ruleId,
        quality: args.quality,
      });
    }
    return stale;
  });
}

function formatAlertText(args: {
  readonly rule: AlertRule;
  readonly incidentId: string;
  readonly eventType: EventType;
  readonly snapshot: ValidatedMetricSnapshot;
  readonly openedAtIso?: string | null;
  readonly reminderReason?: ReminderReason | undefined;
  readonly acknowledged?: boolean | undefined;
  readonly nowIso: string;
  readonly policy: NotifyPolicy;
}): string {
  return renderAlertMessage({
    rule: args.rule,
    incidentId: args.incidentId,
    eventType: args.eventType,
    snapshot: args.snapshot,
    openedAtIso: args.openedAtIso,
    reminderReason: args.reminderReason,
    acknowledged: args.acknowledged,
    nowIso: args.nowIso,
    style: args.policy.textStyle,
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
  readonly policy?: NotifyPolicy;
}): Promise<EvaluationOutcome> {
  const logger = args.logger ?? noopLogger;
  const policy = args.policy ?? DEFAULT_POLICY;
  return args.store.withScopeLock(incidentLockKey(args.ruleId, args.snapshot.scope), async () => {
    // Read inside the lock, so an edit to the rule is either fully before or fully after this sample.
    const rule = await args.store.getRule(args.ruleId);
    if (!rule) return { kind: "skipped", reason: "rule_not_found" };
    if (!rule.data_available) {
      return { kind: "skipped", reason: `data_unavailable:${rule.unavailable_reason ?? "unspecified"}` };
    }
    // Trial = the full alarm cycle, saved and marked, but its messages can never be sent.
    const dryRun = Boolean(args.forceDryRun);
    const trial = rule.dry_run && !dryRun;
    if (!rule.enabled && !args.forceDryRun) {
      return { kind: "skipped", reason: "rule_disabled" };
    }
    if (rule.comparator === "SCHEDULE" || rule.threshold === null) {
      return { kind: "skipped", reason: "rule_is_schedule_only" };
    }
    const threshold = rule.threshold;
    const nowMs = Date.parse(args.nowIso);
    let active = await args.store.getActiveIncident(rule.id, args.snapshot.scope);
    if (active && !dryRun && Boolean(active.trial) !== trial) {
      // The rule went from trial to live (or back): start over, so people never get a follow-up to an alarm they never saw.
      await args.store.upsertIncident({ ...active, state: "RESOLVED", resolved_at: args.nowIso, resolution_reason: "mode_changed" });
      active = null;
    }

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

    // Only a newer sample says anything new. The same sample read again must not open, close or
    // remind just because the wall clock moved on.
    const observedMs = Date.parse(args.snapshot.observed_at);
    if (!dryRun) {
      const seen = [await args.store.getWatermark(rule.id, args.snapshot.scope), active?.last_valid_observed_at];
      if (seen.some((t) => t && observedMs <= Date.parse(t))) {
        return { kind: "skipped", reason: "duplicate_observation" };
      }
      await args.store.setWatermark(rule.id, args.snapshot.scope, args.snapshot.observed_at);
    }

    const value = args.snapshot.value;
    const breached = isBreached(rule.comparator, value, threshold);
    const recThreshold = rule.recovery_threshold ?? threshold;
    const recovered = isRecovered(rule.comparator, value, threshold, recThreshold);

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
        breach_started_at: args.snapshot.observed_at,
        opened_at: opensImmediately ? args.nowIso : null,
        acknowledged_at: null,
        recovery_started_at: null,
        resolved_at: null,
        resolution_reason: null,
        last_valid_observed_at: args.snapshot.observed_at,
        last_notified_at: opensImmediately ? args.nowIso : null,
        data_stale: false,
        ...(trial ? { trial: true } : {}),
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
        policy,
        logger,
      });
    }

    // Case 2: Active incident exists — update last_valid_observed_at and clear stale flag.
    // Nobody knows what happened during a hole in the data, so timers restart after one.
    const interrupted =
      active.data_stale ||
      active.last_valid_observed_at === null ||
      observedMs - Date.parse(active.last_valid_observed_at) > MAX_OBSERVATION_GAP_SEC * 1000;
    const secondsSince = (startedAt: string | null): number =>
      startedAt === null ? 0 : (observedMs - Date.parse(startedAt)) / 1000;
    const base: AlertIncident = {
      ...active,
      ...(interrupted && active.state === "PENDING" ? { breach_started_at: args.snapshot.observed_at } : {}),
      ...(interrupted && active.state === "RECOVERY_PENDING" ? { recovery_started_at: args.snapshot.observed_at } : {}),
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
        if (secondsSince(base.breach_started_at) >= rule.persistence_sec) {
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
            policy,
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
            recovery_started_at: args.snapshot.observed_at,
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
            policy,
            logger,
          });
        }

        // Still breaching (or in hysteresis band): check reminder cooldown only while OPEN
        const due =
          breached && base.last_notified_at !== null
            ? reminderDue({
                policy,
                acknowledged: base.state !== "OPEN",
                cooldownSec: rule.cooldown_sec,
                nowMs,
                openedMs: Date.parse(base.opened_at ?? base.last_notified_at),
                lastNotifiedMs: Date.parse(base.last_notified_at),
                unit: args.snapshot.unit,
                value,
                lastNotifiedValue: base.last_notified_value ?? null,
              })
            : null;
        if (due) {
          const bucket = due === "worse" ? `worse:${observedMs}` : Math.floor(nowMs / (rule.cooldown_sec * 1000));
          const reminded: AlertIncident = { ...base, last_notified_at: args.nowIso };
          if (dryRun) return { kind: "dry_run", wouldEmit: "REMINDER", nextState: base.state };
          return commitWithNotification({
            store: args.store,
            rule,
            incident: reminded,
            eventType: "REMINDER",
            reminderReason: due,
            dedupKey: `${reminded.id}:REMINDER:${bucket}`,
            snapshot: args.snapshot,
            nowIso: args.nowIso,
            policy,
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
        if (secondsSince(base.recovery_started_at) >= rule.recovery_sec) {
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
            policy,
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
  readonly flex?: LineFlexMessage | undefined;
  readonly nowIso: string;
  readonly forceDryRun?: boolean;
}): Promise<{ readonly emitted: boolean; readonly outboxCount: number; readonly reason?: string }> {
  const periodKey = `schedule:${args.ruleId}:${args.localPeriodKey}`;
  return args.store.withScopeLock(periodKey, async () => {
    const rule = await args.store.getRule(args.ruleId);
    if (!rule) return { emitted: false, outboxCount: 0, reason: "rule_not_found" };
    if (!rule.enabled && !args.forceDryRun) {
      return { emitted: false, outboxCount: 0, reason: "rule_disabled" };
    }
    const trial = rule.dry_run && !args.forceDryRun;
    // Own key, so a trial brief never uses up the real one on the day the rule goes live.
    const dedupKey = trial ? `trial:${periodKey}` : periodKey;
    // Checked before inserting anything: a repeat of the same period must not leave a second incident.
    if (await args.store.hasEvent(dedupKey)) {
      return { emitted: false, outboxCount: 0, reason: "already_emitted" };
    }
    const incidentId = randomUUID();
    const payload: OutboundPayload = {
      text: args.text,
      ...(args.flex ? { flex: args.flex } : {}),
      module: rule.module,
      severity: rule.severity,
      incident_id: incidentId,
      event_type: "OPENED",
      dry_run: trial || Boolean(args.forceDryRun),
    };
    const check = validateOutboundPayload(payload);
    if (!check.ok) {
      return { emitted: false, outboxCount: 0, reason: `privacy_blocked:${check.reason}` };
    }
    if (args.forceDryRun) {
      return { emitted: false, outboxCount: 0, reason: "dry_run" };
    }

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
      delivery_problem: routes.length === 0 ? "no_route" : null,
      ...(trial ? { trial: true } : {}),
    };
    const eventId = randomUUID();
    const event: AlertEvent = {
      id: eventId,
      incident_id: incidentId,
      event_type: "OPENED",
      metric_snapshot_ref: { period: args.localPeriodKey },
      rule_revision: rule.revision,
      dedup_key: dedupKey,
      created_at: args.nowIso,
    };
    const outboxItems: OutboxRecord[] = routes.map((r) => ({
      id: randomUUID(),
      event_id: eventId,
      route_id: r.id,
      payload,
      idempotency_key: `${dedupKey}:${r.id}`,
      state: trial ? "SIMULATED" : "PENDING",
      attempts: 0,
      next_attempt_at: args.nowIso,
      lease_until: null,
      lease_owner: null,
    }));
    const res = await args.store.commitIncidentTransition({ incident, event, outboxItems });
    return {
      emitted: res.eventInserted,
      outboxCount: res.outboxInsertedCount,
      ...(routes.length === 0 ? { reason: "no_route" } : {}),
    };
  });
}

async function commitWithNotification(args: {
  readonly store: NotifyStore;
  readonly rule: AlertRule;
  readonly incident: AlertIncident;
  readonly eventType: EventType;
  readonly reminderReason?: ReminderReason | undefined;
  readonly dedupKey: string;
  readonly snapshot: ValidatedMetricSnapshot;
  readonly nowIso: string;
  readonly policy: NotifyPolicy;
  readonly logger: NotifyLogger;
}): Promise<EvaluationOutcome> {
  const routes = await args.store.listRoutesForUnit(args.incident.scope, args.rule.severity);
  const eventId = randomUUID();
  const acknowledged = Boolean(args.incident.acknowledged_at);
  const flex =
    args.policy.textStyle === "current"
      ? renderAlertFlex({
          rule: args.rule,
          incidentId: args.incident.id,
          eventType: args.eventType,
          snapshot: args.snapshot,
          openedAtIso: args.incident.opened_at,
          reminderReason: args.reminderReason,
          acknowledged,
          nowIso: args.nowIso,
        })
      : null;
  const payload: OutboundPayload = {
    text: formatAlertText({
      rule: args.rule,
      incidentId: args.incident.id,
      eventType: args.eventType,
      snapshot: args.snapshot,
      openedAtIso: args.incident.opened_at,
      reminderReason: args.reminderReason,
      acknowledged,
      nowIso: args.nowIso,
      policy: args.policy,
    }),
    ...(flex ? { flex } : {}),
    module: args.rule.module,
    severity: args.rule.severity,
    incident_id: args.incident.id,
    event_type: args.eventType,
    dry_run: args.incident.trial ?? false,
  };

  const privacy = validateOutboundPayload(payload);
  if (!privacy.ok) {
    args.logger.error("outbound_privacy_blocked", {
      rule_id: args.rule.id,
      reason: privacy.reason,
    });
  } else if (routes.length === 0) {
    args.logger.error("alert_has_no_route", { rule_id: args.rule.id, scope: args.incident.scope });
  }
  // The incident is still real when it cannot be sent: keep it and show the problem on the console.
  const problem: DeliveryProblem | null = !privacy.ok ? "privacy_blocked" : routes.length === 0 ? "no_route" : null;
  const incident: AlertIncident = { ...args.incident, delivery_problem: problem, last_notified_value: args.snapshot.value };

  const event: AlertEvent = {
    id: eventId,
    incident_id: args.incident.id,
    event_type: args.eventType,
    metric_snapshot_ref: {
      metric_key: args.snapshot.metric_key,
      value: shownValue(args.snapshot),
      unit: args.snapshot.unit,
      quality: args.snapshot.quality_status,
      observed_at: args.snapshot.observed_at,
    },
    rule_revision: args.rule.revision,
    dedup_key: args.dedupKey,
    created_at: args.nowIso,
  };

  const outboxItems: OutboxRecord[] = (privacy.ok ? routes : []).map((route) => ({
    id: randomUUID(),
    event_id: eventId,
    route_id: route.id,
    payload,
    idempotency_key: `${args.dedupKey}:${route.id}`,
    state: args.incident.trial ? "SIMULATED" : "PENDING",
    attempts: 0,
    next_attempt_at: args.nowIso,
    lease_until: null,
    lease_owner: null,
  }));

  const res = await args.store.commitIncidentTransition({
    incident,
    event,
    outboxItems,
  });

  return {
    kind: "evaluated",
    incident,
    emittedEvent: res.eventInserted ? args.eventType : null,
    enqueuedOutboxCount: res.outboxInsertedCount,
  };
}
