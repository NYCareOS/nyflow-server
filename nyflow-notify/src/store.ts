import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient, QueryResult, QueryResultRow } from "pg";
import type {
  AlertEvent,
  AlertIncident,
  AlertRule,
  AuditLogEntry,
  HoldReason,
  NotificationLogEntry,
  NotificationRoute,
  OutboxRecord,
  OutboxState,
  SendingControl,
} from "./types.js";

export interface NotifyStore {
  getRule(ruleId: string): Promise<AlertRule | null>;
  listRules(): Promise<readonly AlertRule[]>;
  saveRule(rule: AlertRule, expectedRevision?: number): Promise<boolean>;

  getActiveIncident(ruleId: string, scope: string): Promise<AlertIncident | null>;
  getIncidentById(id: string): Promise<AlertIncident | null>;
  listIncidents(filter?: "active"): Promise<readonly AlertIncident[]>;
  upsertIncident(incident: AlertIncident): Promise<AlertIncident>;

  /**
   * Atomically commits incident state + deduped event + outbox items.
   * Returns { inserted: false } if dedup_key already exists (idempotent replay).
   */
  commitIncidentTransition(args: {
    readonly incident: AlertIncident;
    readonly event?: AlertEvent;
    readonly outboxItems?: readonly OutboxRecord[];
  }): Promise<{ readonly eventInserted: boolean; readonly outboxInsertedCount: number }>;

  listEvents(): Promise<readonly AlertEvent[]>;
  listRoutes(): Promise<readonly NotificationRoute[]>;
  getRouteById(routeId: string): Promise<NotificationRoute | null>;
  listRoutesForUnit(unit: string, severity: AlertRule["severity"]): Promise<readonly NotificationRoute[]>;
  saveRoute(route: NotificationRoute): Promise<void>;

  /** True when an event with this dedup key was already recorded. */
  hasEvent(dedupKey: string): Promise<boolean>;

  /** Source time of the newest sample already used for this rule and scope. */
  getWatermark(ruleId: string, scope: string): Promise<string | null>;
  setWatermark(ruleId: string, scope: string, observedAt: string): Promise<void>;

  getSendingControl(): Promise<SendingControl>;
  setSendingControl(control: SendingControl): Promise<void>;

  /**
   * Atomically claims up to `limit` waiting rows, plus rows whose lease ran out before sending began.
   * Each claim gets a new `claim_token`. Rows on hold (see HoldReason) are not claimed.
   */
  claimOutboxBatch(args: {
    readonly workerId: string;
    readonly nowIso: string;
    readonly leaseSec: number;
    readonly limit: number;
  }): Promise<readonly OutboxRecord[]>;

  /**
   * Rows whose worker disappeared after it started sending become UNKNOWN: the message may have
   * arrived, so nobody resends it without checking. Returns their ids.
   */
  expireStartedSends(nowIso: string): Promise<readonly string[]>;

  /** Records the attempt before the message leaves. False when this claim is no longer valid. */
  markSendStarted(args: {
    readonly id: string;
    readonly claimToken: string;
    readonly nowIso: string;
    readonly leaseSec: number;
  }): Promise<boolean>;

  /** Saves the result and its log together. False when this claim is no longer valid (nothing saved). */
  finishOutbox(args: {
    readonly id: string;
    readonly claimToken: string;
    readonly state: OutboxState;
    readonly attempts: number;
    readonly nextAttemptAt: string;
    readonly log: NotificationLogEntry;
  }): Promise<boolean>;

  /** Operator change (retry or reconcile). Null when the row is no longer in `fromState`. */
  moveOutbox(args: {
    readonly id: string;
    readonly fromState: OutboxState;
    readonly toState: OutboxState;
    readonly nowIso: string;
    /** A new key makes the relay treat it as a new message. Only for confirmed non-delivery. */
    readonly newIdempotencyKey?: string;
    readonly log?: NotificationLogEntry;
  }): Promise<OutboxRecord | null>;

  getOutboxById(id: string): Promise<OutboxRecord | null>;
  listOutbox(): Promise<readonly OutboxRecord[]>;

  appendNotificationLog(entry: NotificationLogEntry): Promise<void>;
  listNotificationLogs(): Promise<readonly NotificationLogEntry[]>;

  /** Every acknowledgement of these incidents, oldest first. */
  listAcknowledgements(incidentIds: readonly string[]): Promise<readonly Acknowledgement[]>;
  appendAcknowledgement(args: {
    readonly incidentId: string;
    readonly actorId: string;
    readonly actionNote: string;
    readonly createdAt: string;
  }): Promise<void>;

  appendAuditLog(entry: AuditLogEntry): Promise<void>;
  listAuditLogs(): Promise<readonly AuditLogEntry[]>;

  /**
   * Retention: deletes alert history older than `cutoffIso`, i.e. events created before it,
   * their finished outbox rows and delivery logs, acknowledgements, and closed incidents left
   * with no history. Rules, routes, templates, unfinished outbox rows and the admin audit log stay.
   */
  purgeHistoryBefore(cutoffIso: string): Promise<PurgeCounts>;

  /**
   * Serializes work on the same key, e.g. one (rule_id, scope). In PostgreSQL every store call
   * made inside `fn` runs in the same transaction, so it all commits or none of it does.
   */
  withScopeLock<T>(key: string, fn: () => Promise<T>): Promise<T>;
}

const ACTIVE_STATES = new Set(["PENDING", "OPEN", "ACKNOWLEDGED", "RECOVERY_PENDING"]);
/** Outbox states the worker will not touch again; only these are eligible for retention. */
const FINISHED_OUTBOX_STATES = ["ACCEPTED_BY_PROVIDER", "SIMULATED", "DEAD_LETTER", "CANCELLED", "UNKNOWN"] as const;

const NOT_PAUSED: SendingControl = { paused: false, reason: null, changed_by: null, changed_at: null };
const LOST_WORKER = "worker_lost_after_send_started";

export interface Acknowledgement {
  readonly incident_id: string;
  readonly actor_id: string;
  readonly created_at: string;
}

export interface PurgeCounts {
  readonly logs: number;
  readonly outbox: number;
  readonly events: number;
  readonly acknowledgements: number;
  readonly incidents: number;
}

function incidentLastActivityMs(inc: AlertIncident): number {
  const times = [inc.breach_started_at, inc.opened_at, inc.acknowledged_at, inc.recovery_started_at, inc.resolved_at, inc.last_valid_observed_at, inc.last_notified_at]
    .filter((t): t is string => t !== null)
    .map((t) => Date.parse(t));
  return times.length ? Math.max(...times) : Number.NEGATIVE_INFINITY;
}

/**
 * Deterministic in-memory store that enforces the same uniqueness and locking
 * invariants as PostgreSQL 16 (unique active incident, unique dedup_key,
 * unique idempotency_key, atomic lease claiming) for fast unit/replay/concurrency tests.
 */
/** The last value told may be an exact bed count: it is kept only while the alarm still needs it. */
function withoutSpentValue(inc: AlertIncident): AlertIncident {
  return inc.state === "RESOLVED" && inc.last_notified_value != null ? { ...inc, last_notified_value: null } : inc;
}

export class InMemoryNotifyStore implements NotifyStore {
  private readonly rules = new Map<string, AlertRule>();
  private readonly incidents = new Map<string, AlertIncident>();
  private readonly events = new Map<string, AlertEvent>();
  private readonly eventDedupKeys = new Set<string>();
  private readonly routes = new Map<string, NotificationRoute>();
  private readonly outbox = new Map<string, OutboxRecord>();
  private readonly outboxIdempotencyKeys = new Set<string>();
  private readonly logs: NotificationLogEntry[] = [];
  private readonly acks: { id: string; incidentId: string; actorId: string; actionNote: string; createdAt: string }[] = [];
  private readonly auditLogs: AuditLogEntry[] = [];
  private readonly locks = new Map<string, Promise<void>>();
  private readonly watermarks = new Map<string, string>();
  private sending: SendingControl = NOT_PAUSED;

  async withScopeLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chain = prev.then(() => next);
    this.locks.set(key, chain);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(key) === chain) {
        this.locks.delete(key);
      }
    }
  }

  async getRule(ruleId: string): Promise<AlertRule | null> {
    return this.rules.get(ruleId) ?? null;
  }

  async listRules(): Promise<readonly AlertRule[]> {
    return [...this.rules.values()];
  }

  async saveRule(rule: AlertRule, expectedRevision?: number): Promise<boolean> {
    const existing = this.rules.get(rule.id);
    if (expectedRevision !== undefined && existing && existing.revision !== expectedRevision) {
      return false;
    }
    this.rules.set(rule.id, rule);
    return true;
  }

  async getActiveIncident(ruleId: string, scope: string): Promise<AlertIncident | null> {
    for (const inc of this.incidents.values()) {
      if (inc.rule_id === ruleId && inc.scope === scope && ACTIVE_STATES.has(inc.state)) {
        return inc;
      }
    }
    return null;
  }

  async getIncidentById(id: string): Promise<AlertIncident | null> {
    return this.incidents.get(id) ?? null;
  }

  async listIncidents(filter?: "active"): Promise<readonly AlertIncident[]> {
    const incidents = [...this.incidents.values()];
    return filter === "active" ? incidents.filter((i) => ACTIVE_STATES.has(i.state)) : incidents;
  }

  async upsertIncident(incident: AlertIncident): Promise<AlertIncident> {
    if (ACTIVE_STATES.has(incident.state)) {
      for (const other of this.incidents.values()) {
        if (
          other.id !== incident.id &&
          other.rule_id === incident.rule_id &&
          other.scope === incident.scope &&
          ACTIVE_STATES.has(other.state)
        ) {
          throw new Error(`unique_active_incident_violation:${incident.rule_id}:${incident.scope}`);
        }
      }
    }
    const saved = withoutSpentValue(incident);
    this.incidents.set(saved.id, saved);
    return saved;
  }

  async commitIncidentTransition(args: {
    readonly incident: AlertIncident;
    readonly event?: AlertEvent;
    readonly outboxItems?: readonly OutboxRecord[];
  }): Promise<{ readonly eventInserted: boolean; readonly outboxInsertedCount: number }> {
    await this.upsertIncident(args.incident);
    let eventInserted = false;
    if (args.event) {
      if (!this.eventDedupKeys.has(args.event.dedup_key)) {
        this.eventDedupKeys.add(args.event.dedup_key);
        this.events.set(args.event.id, args.event);
        eventInserted = true;
      }
    }
    let outboxInsertedCount = 0;
    if (eventInserted && args.outboxItems) {
      for (const item of args.outboxItems) {
        if (!this.outboxIdempotencyKeys.has(item.idempotency_key)) {
          this.outboxIdempotencyKeys.add(item.idempotency_key);
          this.outbox.set(item.id, item);
          outboxInsertedCount += 1;
        }
      }
    }
    return { eventInserted, outboxInsertedCount };
  }

  async listEvents(): Promise<readonly AlertEvent[]> {
    return [...this.events.values()];
  }

  async listRoutesForUnit(
    unit: string,
    severity: AlertRule["severity"],
  ): Promise<readonly NotificationRoute[]> {
    return [...this.routes.values()].filter(
      (r) => r.enabled && r.channel_enabled !== false && r.unit === unit && r.severity_filter.includes(severity),
    );
  }

  async saveRoute(route: NotificationRoute): Promise<void> {
    this.routes.set(route.id, route);
  }

  async listRoutes(): Promise<readonly NotificationRoute[]> {
    return [...this.routes.values()];
  }

  async getRouteById(routeId: string): Promise<NotificationRoute | null> {
    return this.routes.get(routeId) ?? null;
  }

  async hasEvent(dedupKey: string): Promise<boolean> {
    return this.eventDedupKeys.has(dedupKey);
  }

  async getWatermark(ruleId: string, scope: string): Promise<string | null> {
    return this.watermarks.get(JSON.stringify([ruleId, scope])) ?? null;
  }

  async setWatermark(ruleId: string, scope: string, observedAt: string): Promise<void> {
    this.watermarks.set(JSON.stringify([ruleId, scope]), observedAt);
  }

  async getSendingControl(): Promise<SendingControl> {
    return this.sending;
  }

  async setSendingControl(control: SendingControl): Promise<void> {
    this.sending = control;
  }

  private holdReason(rec: OutboxRecord): HoldReason | null {
    if (this.sending.paused) return "sending_paused";
    const route = this.routes.get(rec.route_id);
    if (route?.channel_enabled === false) return "channel_disabled";
    if (route && !route.enabled) return "route_disabled";
    const incidentId = this.events.get(rec.event_id)?.incident_id;
    const ruleId = incidentId ? this.incidents.get(incidentId)?.rule_id : undefined;
    const rule = ruleId ? this.rules.get(ruleId) : undefined;
    if (rule && !rule.enabled) return "rule_disabled";
    if (rule?.dry_run) return "rule_dry_run";
    return null;
  }

  async claimOutboxBatch(args: {
    readonly workerId: string;
    readonly nowIso: string;
    readonly leaseSec: number;
    readonly limit: number;
  }): Promise<readonly OutboxRecord[]> {
    const nowMs = Date.parse(args.nowIso);
    const leaseUntil = new Date(nowMs + args.leaseSec * 1000).toISOString();
    const claimed: OutboxRecord[] = [];
    for (const rec of this.outbox.values()) {
      if (claimed.length >= args.limit) break;
      const isReady =
        (rec.state === "PENDING" || rec.state === "RETRY_WAIT") &&
        Date.parse(rec.next_attempt_at) <= nowMs;
      const isExpiredLease =
        rec.state === "PROCESSING" &&
        !rec.send_started_at &&
        rec.lease_until !== null &&
        Date.parse(rec.lease_until) <= nowMs;
      if ((isReady || isExpiredLease) && this.holdReason(rec) === null) {
        const updated: OutboxRecord = {
          ...rec,
          state: "PROCESSING",
          lease_until: leaseUntil,
          lease_owner: args.workerId,
          claim_token: randomUUID(),
          send_started_at: null,
        };
        this.outbox.set(rec.id, updated);
        claimed.push(updated);
      }
    }
    return claimed;
  }

  async expireStartedSends(nowIso: string): Promise<readonly string[]> {
    const nowMs = Date.parse(nowIso);
    const ids: string[] = [];
    for (const rec of this.outbox.values()) {
      if (rec.state !== "PROCESSING" || !rec.send_started_at) continue;
      if (rec.lease_until === null || Date.parse(rec.lease_until) > nowMs) continue;
      this.outbox.set(rec.id, { ...rec, state: "UNKNOWN", lease_until: null, lease_owner: null, claim_token: null });
      this.logs.push({
        outbox_id: rec.id,
        attempt_no: Math.max(1, rec.attempts),
        outcome: "UNKNOWN",
        provider_ref: null,
        error_category: LOST_WORKER,
        attempted_at: rec.send_started_at,
      });
      ids.push(rec.id);
    }
    return ids;
  }

  async markSendStarted(args: {
    readonly id: string;
    readonly claimToken: string;
    readonly nowIso: string;
    readonly leaseSec: number;
  }): Promise<boolean> {
    const rec = this.outbox.get(args.id);
    if (!rec || rec.state !== "PROCESSING" || rec.claim_token !== args.claimToken) return false;
    this.outbox.set(args.id, {
      ...rec,
      attempts: rec.attempts + 1,
      send_started_at: args.nowIso,
      lease_until: new Date(Date.parse(args.nowIso) + args.leaseSec * 1000).toISOString(),
    });
    return true;
  }

  async finishOutbox(args: {
    readonly id: string;
    readonly claimToken: string;
    readonly state: OutboxState;
    readonly attempts: number;
    readonly nextAttemptAt: string;
    readonly log: NotificationLogEntry;
  }): Promise<boolean> {
    const rec = this.outbox.get(args.id);
    if (!rec || rec.state !== "PROCESSING" || rec.claim_token !== args.claimToken) return false;
    this.outbox.set(args.id, {
      ...rec,
      state: args.state,
      attempts: args.attempts,
      next_attempt_at: args.nextAttemptAt,
      lease_until: null,
      lease_owner: null,
      claim_token: null,
      send_started_at: null,
    });
    this.logs.push(args.log);
    return true;
  }

  async moveOutbox(args: {
    readonly id: string;
    readonly fromState: OutboxState;
    readonly toState: OutboxState;
    readonly nowIso: string;
    readonly newIdempotencyKey?: string;
    readonly log?: NotificationLogEntry;
  }): Promise<OutboxRecord | null> {
    const rec = this.outbox.get(args.id);
    if (!rec || rec.state !== args.fromState) return null;
    const key = args.newIdempotencyKey ?? rec.idempotency_key;
    if (key !== rec.idempotency_key) {
      if (this.outboxIdempotencyKeys.has(key)) throw new Error("idempotency_key_taken");
      this.outboxIdempotencyKeys.delete(rec.idempotency_key);
      this.outboxIdempotencyKeys.add(key);
    }
    const updated: OutboxRecord = {
      ...rec,
      state: args.toState,
      idempotency_key: key,
      next_attempt_at: args.nowIso,
      lease_until: null,
      lease_owner: null,
      claim_token: null,
      send_started_at: null,
    };
    this.outbox.set(args.id, updated);
    if (args.log) this.logs.push(args.log);
    return updated;
  }

  async getOutboxById(id: string): Promise<OutboxRecord | null> {
    return this.outbox.get(id) ?? null;
  }

  async listOutbox(): Promise<readonly OutboxRecord[]> {
    return [...this.outbox.values()].map((rec) =>
      rec.state === "PENDING" || rec.state === "RETRY_WAIT" ? { ...rec, hold_reason: this.holdReason(rec) } : rec,
    );
  }

  async appendNotificationLog(entry: NotificationLogEntry): Promise<void> {
    this.logs.push(entry);
  }

  async listNotificationLogs(): Promise<readonly NotificationLogEntry[]> {
    return [...this.logs];
  }

  async listAcknowledgements(incidentIds: readonly string[]): Promise<readonly Acknowledgement[]> {
    return this.acks
      .filter((a) => incidentIds.includes(a.incidentId))
      .map((a) => ({ incident_id: a.incidentId, actor_id: a.actorId, created_at: a.createdAt }))
      .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  }

  async appendAcknowledgement(args: {
    readonly incidentId: string;
    readonly actorId: string;
    readonly actionNote: string;
    readonly createdAt: string;
  }): Promise<void> {
    this.acks.push({ id: randomUUID(), ...args });
  }

  async appendAuditLog(entry: AuditLogEntry): Promise<void> {
    this.auditLogs.push(entry);
  }

  async listAuditLogs(): Promise<readonly AuditLogEntry[]> {
    return [...this.auditLogs];
  }

  async purgeHistoryBefore(cutoffIso: string): Promise<PurgeCounts> {
    const cutoff = Date.parse(cutoffIso);
    const finished = new Set<string>(FINISHED_OUTBOX_STATES);
    const oldEvents = new Set([...this.events.values()].filter((e) => Date.parse(e.created_at) < cutoff).map((e) => e.id));
    const outboxGone = new Set(
      [...this.outbox.values()].filter((o) => oldEvents.has(o.event_id) && finished.has(o.state)).map((o) => o.id),
    );
    const logsBefore = this.logs.length;
    this.logs.splice(0, this.logs.length, ...this.logs.filter((l) => !outboxGone.has(l.outbox_id)));
    for (const id of outboxGone) {
      this.outboxIdempotencyKeys.delete(this.outbox.get(id)!.idempotency_key);
      this.outbox.delete(id);
    }
    const stillReferenced = new Set([...this.outbox.values()].map((o) => o.event_id));
    let events = 0;
    for (const id of oldEvents) {
      if (stillReferenced.has(id)) continue;
      this.eventDedupKeys.delete(this.events.get(id)!.dedup_key);
      this.events.delete(id);
      events++;
    }
    const acksBefore = this.acks.length;
    this.acks.splice(0, this.acks.length, ...this.acks.filter((a) => Date.parse(a.createdAt) >= cutoff));
    const withHistory = new Set([...[...this.events.values()].map((e) => e.incident_id), ...this.acks.map((a) => a.incidentId)]);
    let incidents = 0;
    for (const inc of [...this.incidents.values()]) {
      if (ACTIVE_STATES.has(inc.state) || withHistory.has(inc.id) || incidentLastActivityMs(inc) >= cutoff) continue;
      this.incidents.delete(inc.id);
      incidents++;
    }
    return {
      logs: logsBefore - this.logs.length,
      outbox: outboxGone.size,
      events,
      acknowledgements: acksBefore - this.acks.length,
      incidents,
    };
  }
}

const OUTBOX_COLUMNS =
  "o.id, o.event_id, o.route_id, o.payload, o.idempotency_key, o.state, o.attempts, o.next_attempt_at, o.lease_until, o.lease_owner, o.claim_token, o.send_started_at";

const ROUTE_SELECT = `SELECT r.id, r.channel_id, r.unit, r.severity_filter, r.destination_ref, r.approved_by, r.sandbox, r.enabled,
         r.version, c.enabled AS channel_enabled
  FROM notify.notification_routes r JOIN notify.notification_channels c ON c.id = r.channel_id`;

/** One definition of "on hold" for both the worker's claim and the console's list. */
const HOLD_JOINS = `
  JOIN notify.notification_routes r ON r.id = o.route_id
  JOIN notify.notification_channels c ON c.id = r.channel_id
  JOIN notify.alert_events e ON e.id = o.event_id
  JOIN notify.alert_incidents i ON i.id = e.incident_id
  JOIN notify.alert_rules ru ON ru.id = i.rule_id`;
const HOLD_SQL = `CASE
  WHEN EXISTS (SELECT 1 FROM notify.sending_control WHERE paused) THEN 'sending_paused'
  WHEN NOT c.enabled THEN 'channel_disabled'
  WHEN NOT r.enabled THEN 'route_disabled'
  WHEN NOT ru.enabled THEN 'rule_disabled'
  WHEN ru.dry_run THEN 'rule_dry_run' END`;

/**
 * PostgreSQL 16 store implementing transactional incident/outbox writes
 * and `FOR UPDATE SKIP LOCKED` atomic lease claiming against the `notify` schema.
 */
export class PostgresNotifyStore implements NotifyStore {
  constructor(private readonly pool: Pool) {}

  /** The transaction the current call chain runs in, so nested store calls join it. */
  private readonly tx = new AsyncLocalStorage<PoolClient>();

  private async q<T extends QueryResultRow = QueryResultRow>(
    text: string,
    values: readonly unknown[] = [],
  ): Promise<QueryResult<T>> {
    const res = await (this.tx.getStore() ?? this.pool).query<T>(text, [...values]);
    // Times leave the store as ISO text with milliseconds, the same as the in-memory store.
    for (const row of res.rows as Record<string, unknown>[]) {
      for (const [k, v] of Object.entries(row)) if (v instanceof Date) row[k] = v.toISOString();
    }
    return res;
  }

  private async withTx<T>(fn: () => Promise<T>): Promise<T> {
    if (this.tx.getStore()) return fn();
    const client = await this.pool.connect();
    let broken: Error | undefined;
    try {
      await client.query("BEGIN");
      const result = await this.tx.run(client, fn);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackErr) {
        broken = rollbackErr instanceof Error ? rollbackErr : new Error("rollback_failed");
      }
      throw err;
    } finally {
      client.release(broken);
    }
  }

  async withScopeLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    return this.withTx(async () => {
      await this.q("SELECT pg_advisory_xact_lock(hashtext($1))", [key]);
      return fn();
    });
  }

  async getRule(ruleId: string): Promise<AlertRule | null> {
    const res = await this.q<AlertRule & QueryResultRow>(
      "SELECT id, module, name, metric_key, scope, comparator, threshold, persistence_sec, recovery_threshold, recovery_sec, cooldown_sec, severity, enabled, dry_run, data_available, unavailable_reason, revision FROM notify.alert_rules WHERE id = $1",
      [ruleId],
    );
    return res.rows[0] ?? null;
  }

  async listRules(): Promise<readonly AlertRule[]> {
    const res = await this.q<AlertRule & QueryResultRow>(
      "SELECT id, module, name, metric_key, scope, comparator, threshold, persistence_sec, recovery_threshold, recovery_sec, cooldown_sec, severity, enabled, dry_run, data_available, unavailable_reason, revision FROM notify.alert_rules ORDER BY id",
    );
    return res.rows;
  }

  async saveRule(rule: AlertRule, expectedRevision?: number): Promise<boolean> {
    if (expectedRevision !== undefined) {
      const res = await this.q(
        `UPDATE notify.alert_rules
         SET threshold = $2, persistence_sec = $3, recovery_threshold = $4, recovery_sec = $5,
             cooldown_sec = $6, severity = $7, enabled = $8, dry_run = $9,
             data_available = $10, unavailable_reason = $11, revision = $12, updated_at = NOW()
         WHERE id = $1 AND revision = $13`,
        [
          rule.id,
          rule.threshold,
          rule.persistence_sec,
          rule.recovery_threshold,
          rule.recovery_sec,
          rule.cooldown_sec,
          rule.severity,
          rule.enabled,
          rule.dry_run,
          rule.data_available,
          rule.unavailable_reason,
          rule.revision,
          expectedRevision,
        ],
      );
      return (res.rowCount ?? 0) === 1;
    }
    await this.q(
      `INSERT INTO notify.alert_rules
         (id, module, name, metric_key, scope, comparator, threshold, persistence_sec, recovery_threshold,
          recovery_sec, cooldown_sec, severity, enabled, dry_run, data_available, unavailable_reason, revision)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
       ON CONFLICT (id) DO UPDATE SET
         threshold = EXCLUDED.threshold, enabled = EXCLUDED.enabled, dry_run = EXCLUDED.dry_run,
         revision = EXCLUDED.revision, updated_at = NOW()`,
      [
        rule.id,
        rule.module,
        rule.name,
        rule.metric_key,
        rule.scope,
        rule.comparator,
        rule.threshold,
        rule.persistence_sec,
        rule.recovery_threshold,
        rule.recovery_sec,
        rule.cooldown_sec,
        rule.severity,
        rule.enabled,
        rule.dry_run,
        rule.data_available,
        rule.unavailable_reason,
        rule.revision,
      ],
    );
    return true;
  }

  async getActiveIncident(ruleId: string, scope: string): Promise<AlertIncident | null> {
    const res = await this.q<AlertIncident & QueryResultRow>(
      `SELECT id, rule_id, scope, state, severity, breach_started_at, opened_at, acknowledged_at,
              recovery_started_at, resolved_at, resolution_reason, last_valid_observed_at, last_notified_at, data_stale, delivery_problem, trial, last_notified_value
       FROM notify.alert_incidents
       WHERE rule_id = $1 AND scope = $2 AND state IN ('PENDING','OPEN','ACKNOWLEDGED','RECOVERY_PENDING')
       LIMIT 1`,
      [ruleId, scope],
    );
    return res.rows[0] ?? null;
  }

  async getIncidentById(id: string): Promise<AlertIncident | null> {
    const res = await this.q<AlertIncident & QueryResultRow>(
      `SELECT id, rule_id, scope, state, severity, breach_started_at, opened_at, acknowledged_at,
              recovery_started_at, resolved_at, resolution_reason, last_valid_observed_at, last_notified_at, data_stale, delivery_problem, trial, last_notified_value
       FROM notify.alert_incidents WHERE id = $1`,
      [id],
    );
    return res.rows[0] ?? null;
  }

  async listIncidents(filter?: "active"): Promise<readonly AlertIncident[]> {
    // Filter before ordering: a long-running alarm may predate hundreds of closed incidents.
    const selection = filter === "active"
      ? "WHERE state IN ('PENDING','OPEN','ACKNOWLEDGED','RECOVERY_PENDING') ORDER BY created_at DESC"
      : "ORDER BY created_at DESC LIMIT 200";
    const res = await this.q<AlertIncident & QueryResultRow>(
      `SELECT id, rule_id, scope, state, severity, breach_started_at, opened_at, acknowledged_at,
              recovery_started_at, resolved_at, resolution_reason, last_valid_observed_at, last_notified_at, data_stale, delivery_problem, trial, last_notified_value
       FROM notify.alert_incidents ${selection}`,
    );
    return res.rows;
  }

  async upsertIncident(incident: AlertIncident): Promise<AlertIncident> {
    const inc = withoutSpentValue(incident);
    await this.q(
      `INSERT INTO notify.alert_incidents
         (id, rule_id, scope, state, severity, breach_started_at, opened_at, acknowledged_at,
          recovery_started_at, resolved_at, resolution_reason, last_valid_observed_at, last_notified_at, data_stale, delivery_problem, trial, last_notified_value)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
       ON CONFLICT (id) DO UPDATE SET
         state = EXCLUDED.state, severity = EXCLUDED.severity,
         breach_started_at = EXCLUDED.breach_started_at, opened_at = EXCLUDED.opened_at,
         acknowledged_at = EXCLUDED.acknowledged_at, recovery_started_at = EXCLUDED.recovery_started_at,
         resolved_at = EXCLUDED.resolved_at, resolution_reason = EXCLUDED.resolution_reason,
         last_valid_observed_at = EXCLUDED.last_valid_observed_at, last_notified_at = EXCLUDED.last_notified_at,
         data_stale = EXCLUDED.data_stale, delivery_problem = EXCLUDED.delivery_problem,
         last_notified_value = EXCLUDED.last_notified_value, updated_at = NOW()`,
      [
        inc.id,
        inc.rule_id,
        inc.scope,
        inc.state,
        inc.severity,
        inc.breach_started_at,
        inc.opened_at,
        inc.acknowledged_at,
        inc.recovery_started_at,
        inc.resolved_at,
        inc.resolution_reason,
        inc.last_valid_observed_at,
        inc.last_notified_at,
        inc.data_stale,
        inc.delivery_problem ?? null,
        inc.trial ?? false,
        inc.last_notified_value ?? null,
      ],
    );
    return inc;
  }

  async commitIncidentTransition(args: {
    readonly incident: AlertIncident;
    readonly event?: AlertEvent;
    readonly outboxItems?: readonly OutboxRecord[];
  }): Promise<{ readonly eventInserted: boolean; readonly outboxInsertedCount: number }> {
    return this.withTx(async () => {
      await this.upsertIncident(args.incident);
      let eventInserted = false;
      if (args.event) {
        const evRes = await this.q(
          `INSERT INTO notify.alert_events (id, incident_id, event_type, metric_snapshot_ref, rule_revision, dedup_key, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7)
           ON CONFLICT (dedup_key) DO NOTHING`,
          [
            args.event.id,
            args.event.incident_id,
            args.event.event_type,
            JSON.stringify(args.event.metric_snapshot_ref),
            args.event.rule_revision,
            args.event.dedup_key,
            args.event.created_at,
          ],
        );
        eventInserted = (evRes.rowCount ?? 0) === 1;
      }
      let outboxInsertedCount = 0;
      if (eventInserted && args.outboxItems) {
        for (const item of args.outboxItems) {
          const obRes = await this.q(
            `INSERT INTO notify.notification_outbox
               (id, event_id, route_id, payload, idempotency_key, state, attempts, next_attempt_at, lease_until, lease_owner)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
             ON CONFLICT (idempotency_key) DO NOTHING`,
            [
              item.id,
              item.event_id,
              item.route_id,
              JSON.stringify(item.payload),
              item.idempotency_key,
              item.state,
              item.attempts,
              item.next_attempt_at,
              item.lease_until,
              item.lease_owner,
            ],
          );
          outboxInsertedCount += obRes.rowCount ?? 0;
        }
      }
      return { eventInserted, outboxInsertedCount };
    });
  }

  async listEvents(): Promise<readonly AlertEvent[]> {
    const res = await this.q<AlertEvent & QueryResultRow>(
      "SELECT id, incident_id, event_type, metric_snapshot_ref, rule_revision, dedup_key, created_at FROM notify.alert_events ORDER BY created_at DESC LIMIT 200",
    );
    return res.rows;
  }

  async listRoutes(): Promise<readonly NotificationRoute[]> {
    const res = await this.q<NotificationRoute & QueryResultRow>(
      `${ROUTE_SELECT} ORDER BY r.id`,
    );
    return res.rows;
  }

  async getRouteById(routeId: string): Promise<NotificationRoute | null> {
    const res = await this.q<NotificationRoute & QueryResultRow>(
      `${ROUTE_SELECT} WHERE r.id = $1`,
      [routeId],
    );
    return res.rows[0] ?? null;
  }

  async listRoutesForUnit(
    unit: string,
    severity: AlertRule["severity"],
  ): Promise<readonly NotificationRoute[]> {
    const res = await this.q<NotificationRoute & QueryResultRow>(
      `${ROUTE_SELECT} WHERE r.enabled AND c.enabled AND r.unit = $1 AND $2 = ANY(r.severity_filter)`,
      [unit, severity],
    );
    return res.rows;
  }

  async saveRoute(route: NotificationRoute): Promise<void> {
    await this.q(
      `INSERT INTO notify.notification_routes (id, channel_id, unit, severity_filter, destination_ref, approved_by, sandbox, enabled)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (id) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = NOW()`,
      [
        route.id,
        route.channel_id,
        route.unit,
        route.severity_filter,
        route.destination_ref,
        route.approved_by,
        route.sandbox,
        route.enabled,
      ],
    );
  }

  async hasEvent(dedupKey: string): Promise<boolean> {
    const res = await this.q("SELECT 1 FROM notify.alert_events WHERE dedup_key = $1", [dedupKey]);
    return res.rows.length > 0;
  }

  async getWatermark(ruleId: string, scope: string): Promise<string | null> {
    const res = await this.q<{ observed_at: string }>(
      "SELECT observed_at FROM notify.observation_watermarks WHERE rule_id = $1 AND scope = $2",
      [ruleId, scope],
    );
    return res.rows[0]?.observed_at ?? null;
  }

  async setWatermark(ruleId: string, scope: string, observedAt: string): Promise<void> {
    await this.q(
      `INSERT INTO notify.observation_watermarks (rule_id, scope, observed_at) VALUES ($1,$2,$3)
       ON CONFLICT (rule_id, scope) DO UPDATE SET observed_at = EXCLUDED.observed_at, updated_at = NOW()`,
      [ruleId, scope, observedAt],
    );
  }

  async getSendingControl(): Promise<SendingControl> {
    const res = await this.q<SendingControl & QueryResultRow>(
      "SELECT paused, reason, changed_by, changed_at FROM notify.sending_control WHERE id = 1",
    );
    return res.rows[0] ?? NOT_PAUSED;
  }

  async setSendingControl(control: SendingControl): Promise<void> {
    await this.q(
      `INSERT INTO notify.sending_control (id, paused, reason, changed_by, changed_at) VALUES (1,$1,$2,$3,$4)
       ON CONFLICT (id) DO UPDATE SET paused = EXCLUDED.paused, reason = EXCLUDED.reason,
         changed_by = EXCLUDED.changed_by, changed_at = EXCLUDED.changed_at`,
      [control.paused, control.reason, control.changed_by, control.changed_at],
    );
  }

  async claimOutboxBatch(args: {
    readonly workerId: string;
    readonly nowIso: string;
    readonly leaseSec: number;
    readonly limit: number;
  }): Promise<readonly OutboxRecord[]> {
    const res = await this.q<OutboxRecord & QueryResultRow>(
      `WITH candidate AS (
         SELECT o.id FROM notify.notification_outbox o ${HOLD_JOINS}
         WHERE ((o.state IN ('PENDING','RETRY_WAIT') AND o.next_attempt_at <= $1::timestamptz)
             OR (o.state = 'PROCESSING' AND o.send_started_at IS NULL AND o.lease_until <= $1::timestamptz))
           AND (${HOLD_SQL}) IS NULL
         ORDER BY o.next_attempt_at ASC, o.created_at ASC
         LIMIT $2
         FOR UPDATE OF o SKIP LOCKED
       )
       UPDATE notify.notification_outbox o
       SET state = 'PROCESSING',
           lease_until = $1::timestamptz + ($3 || ' seconds')::interval,
           lease_owner = $4,
           claim_token = gen_random_uuid(),
           send_started_at = NULL,
           updated_at = NOW()
       FROM candidate
       WHERE o.id = candidate.id
       RETURNING ${OUTBOX_COLUMNS}`,
      [args.nowIso, args.limit, String(args.leaseSec), args.workerId],
    );
    return res.rows;
  }

  async expireStartedSends(nowIso: string): Promise<readonly string[]> {
    const res = await this.q<{ outbox_id: string }>(
      `WITH lost AS (
         SELECT id, send_started_at FROM notify.notification_outbox
         WHERE state = 'PROCESSING' AND send_started_at IS NOT NULL AND lease_until <= $1::timestamptz
         FOR UPDATE SKIP LOCKED
       ), moved AS (
         UPDATE notify.notification_outbox o
         SET state = 'UNKNOWN', lease_until = NULL, lease_owner = NULL, claim_token = NULL, updated_at = NOW()
         FROM lost WHERE o.id = lost.id
         RETURNING o.id, o.attempts, lost.send_started_at
       )
       INSERT INTO notify.notification_logs (outbox_id, attempt_no, outcome, error_category, attempted_at)
       SELECT id, GREATEST(attempts, 1), 'UNKNOWN', $2, send_started_at FROM moved
       RETURNING outbox_id`,
      [nowIso, LOST_WORKER],
    );
    return res.rows.map((r) => r.outbox_id);
  }

  async markSendStarted(args: {
    readonly id: string;
    readonly claimToken: string;
    readonly nowIso: string;
    readonly leaseSec: number;
  }): Promise<boolean> {
    const res = await this.q(
      `UPDATE notify.notification_outbox
       SET attempts = attempts + 1, send_started_at = $3::timestamptz,
           lease_until = $3::timestamptz + ($4 || ' seconds')::interval, updated_at = NOW()
       WHERE id = $1 AND state = 'PROCESSING' AND claim_token = $2`,
      [args.id, args.claimToken, args.nowIso, String(args.leaseSec)],
    );
    return (res.rowCount ?? 0) === 1;
  }

  async finishOutbox(args: {
    readonly id: string;
    readonly claimToken: string;
    readonly state: OutboxState;
    readonly attempts: number;
    readonly nextAttemptAt: string;
    readonly log: NotificationLogEntry;
  }): Promise<boolean> {
    return this.withTx(async () => {
      const res = await this.q(
        `UPDATE notify.notification_outbox
         SET state = $3, attempts = $4, next_attempt_at = $5, lease_until = NULL, lease_owner = NULL,
             claim_token = NULL, send_started_at = NULL, updated_at = NOW()
         WHERE id = $1 AND state = 'PROCESSING' AND claim_token = $2`,
        [args.id, args.claimToken, args.state, args.attempts, args.nextAttemptAt],
      );
      if ((res.rowCount ?? 0) !== 1) return false;
      await this.appendNotificationLog(args.log);
      return true;
    });
  }

  async moveOutbox(args: {
    readonly id: string;
    readonly fromState: OutboxState;
    readonly toState: OutboxState;
    readonly nowIso: string;
    readonly newIdempotencyKey?: string;
    readonly log?: NotificationLogEntry;
  }): Promise<OutboxRecord | null> {
    return this.withTx(async () => {
      const res = await this.q<OutboxRecord & QueryResultRow>(
        `UPDATE notify.notification_outbox o
         SET state = $3, next_attempt_at = $4, idempotency_key = COALESCE($5, o.idempotency_key),
             lease_until = NULL, lease_owner = NULL, claim_token = NULL, send_started_at = NULL, updated_at = NOW()
         WHERE o.id = $1 AND o.state = $2
         RETURNING ${OUTBOX_COLUMNS}`,
        [args.id, args.fromState, args.toState, args.nowIso, args.newIdempotencyKey ?? null],
      );
      const row = res.rows[0];
      if (!row) return null;
      if (args.log) await this.appendNotificationLog(args.log);
      return row;
    });
  }

  async getOutboxById(id: string): Promise<OutboxRecord | null> {
    const res = await this.q<OutboxRecord & QueryResultRow>(
      `SELECT ${OUTBOX_COLUMNS} FROM notify.notification_outbox o WHERE o.id = $1`,
      [id],
    );
    return res.rows[0] ?? null;
  }

  async listOutbox(): Promise<readonly OutboxRecord[]> {
    const res = await this.q<OutboxRecord & QueryResultRow>(
      `SELECT ${OUTBOX_COLUMNS},
              CASE WHEN o.state IN ('PENDING','RETRY_WAIT') THEN (${HOLD_SQL}) END AS hold_reason
       FROM notify.notification_outbox o ${HOLD_JOINS}
       ORDER BY o.created_at DESC LIMIT 200`,
    );
    return res.rows;
  }

  async appendNotificationLog(entry: NotificationLogEntry): Promise<void> {
    await this.q(
      `INSERT INTO notify.notification_logs (outbox_id, attempt_no, outcome, provider_ref, error_category, attempted_at)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [
        entry.outbox_id,
        entry.attempt_no,
        entry.outcome,
        entry.provider_ref,
        entry.error_category,
        entry.attempted_at,
      ],
    );
  }

  async listNotificationLogs(): Promise<readonly NotificationLogEntry[]> {
    const res = await this.q<NotificationLogEntry & QueryResultRow>(
      "SELECT outbox_id, attempt_no, outcome, provider_ref, error_category, attempted_at FROM notify.notification_logs ORDER BY attempted_at DESC LIMIT 200",
    );
    return res.rows;
  }

  async listAcknowledgements(incidentIds: readonly string[]): Promise<readonly Acknowledgement[]> {
    if (incidentIds.length === 0) return [];
    const res = await this.q<Acknowledgement & QueryResultRow>(
      "SELECT incident_id, actor_id, created_at FROM notify.alert_acknowledgements WHERE incident_id = ANY($1::uuid[]) ORDER BY created_at, id",
      [incidentIds],
    );
    return res.rows;
  }

  async appendAcknowledgement(args: {
    readonly incidentId: string;
    readonly actorId: string;
    readonly actionNote: string;
    readonly createdAt: string;
  }): Promise<void> {
    await this.q(
      "INSERT INTO notify.alert_acknowledgements (id, incident_id, actor_id, action_note, created_at) VALUES ($1,$2,$3,$4,$5)",
      [randomUUID(), args.incidentId, args.actorId, args.actionNote, args.createdAt],
    );
  }

  async appendAuditLog(entry: AuditLogEntry): Promise<void> {
    await this.q(
      "INSERT INTO notify.notify_audit_log (actor_id, actor_role, action, entity, redacted_before_after, created_at) VALUES ($1,$2,$3,$4,$5,$6)",
      [
        entry.actor_id,
        entry.actor_role,
        entry.action,
        entry.entity,
        JSON.stringify(entry.redacted_before_after),
        entry.created_at,
      ],
    );
  }

  async listAuditLogs(): Promise<readonly AuditLogEntry[]> {
    const res = await this.q<AuditLogEntry & QueryResultRow>(
      "SELECT actor_id, actor_role, action, entity, redacted_before_after, created_at FROM notify.notify_audit_log ORDER BY created_at DESC LIMIT 200",
    );
    return res.rows;
  }

  async purgeHistoryBefore(cutoffIso: string): Promise<PurgeCounts> {
    return this.withTx(async () => {
      const finished = [...FINISHED_OUTBOX_STATES];
      await this.q(
        `CREATE TEMP TABLE purge_outbox ON COMMIT DROP AS
           SELECT o.id FROM notify.notification_outbox o JOIN notify.alert_events e ON e.id = o.event_id
            WHERE e.created_at < $1 AND o.state = ANY($2::text[])`,
        [cutoffIso, finished],
      );
      const logs = await this.q("DELETE FROM notify.notification_logs WHERE outbox_id IN (SELECT id FROM purge_outbox)");
      const outbox = await this.q("DELETE FROM notify.notification_outbox WHERE id IN (SELECT id FROM purge_outbox)");
      const events = await this.q(
        `DELETE FROM notify.alert_events e WHERE e.created_at < $1
            AND NOT EXISTS (SELECT 1 FROM notify.notification_outbox o WHERE o.event_id = e.id)`,
        [cutoffIso],
      );
      const acks = await this.q("DELETE FROM notify.alert_acknowledgements WHERE created_at < $1", [cutoffIso]);
      const incidents = await this.q(
        `DELETE FROM notify.alert_incidents i
          WHERE i.state NOT IN ('PENDING', 'OPEN', 'ACKNOWLEDGED', 'RECOVERY_PENDING')
            AND COALESCE(GREATEST(i.breach_started_at, i.opened_at, i.acknowledged_at, i.recovery_started_at,
                                  i.resolved_at, i.last_valid_observed_at, i.last_notified_at), '-infinity') < $1
            AND NOT EXISTS (SELECT 1 FROM notify.alert_events e WHERE e.incident_id = i.id)
            AND NOT EXISTS (SELECT 1 FROM notify.alert_acknowledgements a WHERE a.incident_id = i.id)`,
        [cutoffIso],
      );
      return {
        logs: logs.rowCount ?? 0,
        outbox: outbox.rowCount ?? 0,
        events: events.rowCount ?? 0,
        acknowledgements: acks.rowCount ?? 0,
        incidents: incidents.rowCount ?? 0,
      };
    });
  }
}
