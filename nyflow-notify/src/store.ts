import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type {
  AlertEvent,
  AlertIncident,
  AlertRule,
  AuditLogEntry,
  NotificationLogEntry,
  NotificationRoute,
  OutboxRecord,
  OutboxState,
} from "./types.js";

export interface NotifyStore {
  getRule(ruleId: string): Promise<AlertRule | null>;
  listRules(): Promise<readonly AlertRule[]>;
  saveRule(rule: AlertRule, expectedRevision?: number): Promise<boolean>;

  getActiveIncident(ruleId: string, scope: string): Promise<AlertIncident | null>;
  getIncidentById(id: string): Promise<AlertIncident | null>;
  listIncidents(): Promise<readonly AlertIncident[]>;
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

  /**
   * Atomically claims up to `limit` claimable or lease-expired outbox rows.
   */
  claimOutboxBatch(args: {
    readonly workerId: string;
    readonly nowIso: string;
    readonly leaseSec: number;
    readonly limit: number;
  }): Promise<readonly OutboxRecord[]>;

  updateOutboxState(args: {
    readonly id: string;
    readonly state: OutboxState;
    readonly attempts: number;
    readonly nextAttemptAt: string;
    readonly leaseUntil: string | null;
    readonly leaseOwner: string | null;
  }): Promise<void>;

  getOutboxById(id: string): Promise<OutboxRecord | null>;
  listOutbox(): Promise<readonly OutboxRecord[]>;

  appendNotificationLog(entry: NotificationLogEntry): Promise<void>;
  listNotificationLogs(): Promise<readonly NotificationLogEntry[]>;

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
   * Serializes concurrent evaluations for the same (rule_id, scope).
   */
  withScopeLock<T>(key: string, fn: () => Promise<T>): Promise<T>;
}

const ACTIVE_STATES = new Set(["PENDING", "OPEN", "ACKNOWLEDGED", "RECOVERY_PENDING"]);
/** Outbox states the worker will not touch again; only these are eligible for retention. */
const FINISHED_OUTBOX_STATES = ["ACCEPTED_BY_PROVIDER", "DEAD_LETTER", "CANCELLED", "UNKNOWN"] as const;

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

  async listIncidents(): Promise<readonly AlertIncident[]> {
    return [...this.incidents.values()];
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
    this.incidents.set(incident.id, incident);
    return incident;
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
      (r) => r.enabled && r.unit === unit && r.severity_filter.includes(severity),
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
        rec.lease_until !== null &&
        Date.parse(rec.lease_until) <= nowMs;
      if (isReady || isExpiredLease) {
        const updated: OutboxRecord = {
          ...rec,
          state: "PROCESSING",
          lease_until: leaseUntil,
          lease_owner: args.workerId,
        };
        this.outbox.set(rec.id, updated);
        claimed.push(updated);
      }
    }
    return claimed;
  }

  async updateOutboxState(args: {
    readonly id: string;
    readonly state: OutboxState;
    readonly attempts: number;
    readonly nextAttemptAt: string;
    readonly leaseUntil: string | null;
    readonly leaseOwner: string | null;
  }): Promise<void> {
    const existing = this.outbox.get(args.id);
    if (!existing) throw new Error(`outbox_not_found:${args.id}`);
    this.outbox.set(args.id, {
      ...existing,
      state: args.state,
      attempts: args.attempts,
      next_attempt_at: args.nextAttemptAt,
      lease_until: args.leaseUntil,
      lease_owner: args.leaseOwner,
    });
  }

  async getOutboxById(id: string): Promise<OutboxRecord | null> {
    return this.outbox.get(id) ?? null;
  }

  async listOutbox(): Promise<readonly OutboxRecord[]> {
    return [...this.outbox.values()];
  }

  async appendNotificationLog(entry: NotificationLogEntry): Promise<void> {
    this.logs.push(entry);
  }

  async listNotificationLogs(): Promise<readonly NotificationLogEntry[]> {
    return [...this.logs];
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

/**
 * PostgreSQL 16 store implementing transactional incident/outbox writes
 * and `FOR UPDATE SKIP LOCKED` atomic lease claiming against the `notify` schema.
 */
export class PostgresNotifyStore implements NotifyStore {
  constructor(private readonly pool: Pool) {}

  private async withTx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async withScopeLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    return this.withTx(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [key]);
      return fn();
    });
  }

  async getRule(ruleId: string): Promise<AlertRule | null> {
    const res = await this.pool.query<AlertRule>(
      "SELECT id, module, name, metric_key, scope, comparator, threshold, persistence_sec, recovery_threshold, recovery_sec, cooldown_sec, severity, enabled, dry_run, data_available, unavailable_reason, revision FROM notify.alert_rules WHERE id = $1",
      [ruleId],
    );
    return res.rows[0] ?? null;
  }

  async listRules(): Promise<readonly AlertRule[]> {
    const res = await this.pool.query<AlertRule>(
      "SELECT id, module, name, metric_key, scope, comparator, threshold, persistence_sec, recovery_threshold, recovery_sec, cooldown_sec, severity, enabled, dry_run, data_available, unavailable_reason, revision FROM notify.alert_rules ORDER BY id",
    );
    return res.rows;
  }

  async saveRule(rule: AlertRule, expectedRevision?: number): Promise<boolean> {
    if (expectedRevision !== undefined) {
      const res = await this.pool.query(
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
    await this.pool.query(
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
    const res = await this.pool.query<AlertIncident>(
      `SELECT id, rule_id, scope, state, severity, breach_started_at, opened_at, acknowledged_at,
              recovery_started_at, resolved_at, resolution_reason, last_valid_observed_at, last_notified_at, data_stale
       FROM notify.alert_incidents
       WHERE rule_id = $1 AND scope = $2 AND state IN ('PENDING','OPEN','ACKNOWLEDGED','RECOVERY_PENDING')
       LIMIT 1`,
      [ruleId, scope],
    );
    return res.rows[0] ?? null;
  }

  async getIncidentById(id: string): Promise<AlertIncident | null> {
    const res = await this.pool.query<AlertIncident>(
      `SELECT id, rule_id, scope, state, severity, breach_started_at, opened_at, acknowledged_at,
              recovery_started_at, resolved_at, resolution_reason, last_valid_observed_at, last_notified_at, data_stale
       FROM notify.alert_incidents WHERE id = $1`,
      [id],
    );
    return res.rows[0] ?? null;
  }

  async listIncidents(): Promise<readonly AlertIncident[]> {
    const res = await this.pool.query<AlertIncident>(
      `SELECT id, rule_id, scope, state, severity, breach_started_at, opened_at, acknowledged_at,
              recovery_started_at, resolved_at, resolution_reason, last_valid_observed_at, last_notified_at, data_stale
       FROM notify.alert_incidents ORDER BY created_at DESC LIMIT 200`,
    );
    return res.rows;
  }

  async upsertIncident(inc: AlertIncident): Promise<AlertIncident> {
    await this.pool.query(
      `INSERT INTO notify.alert_incidents
         (id, rule_id, scope, state, severity, breach_started_at, opened_at, acknowledged_at,
          recovery_started_at, resolved_at, resolution_reason, last_valid_observed_at, last_notified_at, data_stale)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       ON CONFLICT (id) DO UPDATE SET
         state = EXCLUDED.state, severity = EXCLUDED.severity,
         breach_started_at = EXCLUDED.breach_started_at, opened_at = EXCLUDED.opened_at,
         acknowledged_at = EXCLUDED.acknowledged_at, recovery_started_at = EXCLUDED.recovery_started_at,
         resolved_at = EXCLUDED.resolved_at, resolution_reason = EXCLUDED.resolution_reason,
         last_valid_observed_at = EXCLUDED.last_valid_observed_at, last_notified_at = EXCLUDED.last_notified_at,
         data_stale = EXCLUDED.data_stale, updated_at = NOW()`,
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
      ],
    );
    return inc;
  }

  async commitIncidentTransition(args: {
    readonly incident: AlertIncident;
    readonly event?: AlertEvent;
    readonly outboxItems?: readonly OutboxRecord[];
  }): Promise<{ readonly eventInserted: boolean; readonly outboxInsertedCount: number }> {
    return this.withTx(async (client) => {
      const inc = args.incident;
      await client.query(
        `INSERT INTO notify.alert_incidents
           (id, rule_id, scope, state, severity, breach_started_at, opened_at, acknowledged_at,
            recovery_started_at, resolved_at, resolution_reason, last_valid_observed_at, last_notified_at, data_stale)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         ON CONFLICT (id) DO UPDATE SET
           state = EXCLUDED.state, severity = EXCLUDED.severity,
           breach_started_at = EXCLUDED.breach_started_at, opened_at = EXCLUDED.opened_at,
           acknowledged_at = EXCLUDED.acknowledged_at, recovery_started_at = EXCLUDED.recovery_started_at,
           resolved_at = EXCLUDED.resolved_at, resolution_reason = EXCLUDED.resolution_reason,
           last_valid_observed_at = EXCLUDED.last_valid_observed_at, last_notified_at = EXCLUDED.last_notified_at,
           data_stale = EXCLUDED.data_stale, updated_at = NOW()`,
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
        ],
      );
      let eventInserted = false;
      if (args.event) {
        const evRes = await client.query(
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
          const obRes = await client.query(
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
    const res = await this.pool.query<AlertEvent>(
      "SELECT id, incident_id, event_type, metric_snapshot_ref, rule_revision, dedup_key, created_at FROM notify.alert_events ORDER BY created_at DESC LIMIT 200",
    );
    return res.rows;
  }

  async listRoutes(): Promise<readonly NotificationRoute[]> {
    const res = await this.pool.query<NotificationRoute>(
      "SELECT id, channel_id, unit, severity_filter, destination_ref, approved_by, sandbox, enabled FROM notify.notification_routes ORDER BY id",
    );
    return res.rows;
  }

  async getRouteById(routeId: string): Promise<NotificationRoute | null> {
    const res = await this.pool.query<NotificationRoute>(
      "SELECT id, channel_id, unit, severity_filter, destination_ref, approved_by, sandbox, enabled FROM notify.notification_routes WHERE id = $1",
      [routeId],
    );
    return res.rows[0] ?? null;
  }

  async listRoutesForUnit(
    unit: string,
    severity: AlertRule["severity"],
  ): Promise<readonly NotificationRoute[]> {
    const res = await this.pool.query<NotificationRoute>(
      `SELECT id, channel_id, unit, severity_filter, destination_ref, approved_by, sandbox, enabled
       FROM notify.notification_routes
       WHERE enabled = TRUE AND unit = $1 AND $2 = ANY(severity_filter)`,
      [unit, severity],
    );
    return res.rows;
  }

  async saveRoute(route: NotificationRoute): Promise<void> {
    await this.pool.query(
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

  async claimOutboxBatch(args: {
    readonly workerId: string;
    readonly nowIso: string;
    readonly leaseSec: number;
    readonly limit: number;
  }): Promise<readonly OutboxRecord[]> {
    return this.withTx(async (client) => {
      const res = await client.query<OutboxRecord>(
        `WITH candidate AS (
           SELECT id FROM notify.notification_outbox
           WHERE (state IN ('PENDING','RETRY_WAIT') AND next_attempt_at <= $1::timestamptz)
              OR (state = 'PROCESSING' AND lease_until <= $1::timestamptz)
           ORDER BY next_attempt_at ASC
           LIMIT $2
           FOR UPDATE SKIP LOCKED
         )
         UPDATE notify.notification_outbox o
         SET state = 'PROCESSING',
             lease_until = $1::timestamptz + ($3 || ' seconds')::interval,
             lease_owner = $4,
             updated_at = NOW()
         FROM candidate
         WHERE o.id = candidate.id
         RETURNING o.id, o.event_id, o.route_id, o.payload, o.idempotency_key, o.state, o.attempts, o.next_attempt_at, o.lease_until, o.lease_owner`,
        [args.nowIso, args.limit, String(args.leaseSec), args.workerId],
      );
      return res.rows;
    });
  }

  async updateOutboxState(args: {
    readonly id: string;
    readonly state: OutboxState;
    readonly attempts: number;
    readonly nextAttemptAt: string;
    readonly leaseUntil: string | null;
    readonly leaseOwner: string | null;
  }): Promise<void> {
    await this.pool.query(
      `UPDATE notify.notification_outbox
       SET state = $2, attempts = $3, next_attempt_at = $4, lease_until = $5, lease_owner = $6, updated_at = NOW()
       WHERE id = $1`,
      [args.id, args.state, args.attempts, args.nextAttemptAt, args.leaseUntil, args.leaseOwner],
    );
  }

  async getOutboxById(id: string): Promise<OutboxRecord | null> {
    const res = await this.pool.query<OutboxRecord>(
      "SELECT id, event_id, route_id, payload, idempotency_key, state, attempts, next_attempt_at, lease_until, lease_owner FROM notify.notification_outbox WHERE id = $1",
      [id],
    );
    return res.rows[0] ?? null;
  }

  async listOutbox(): Promise<readonly OutboxRecord[]> {
    const res = await this.pool.query<OutboxRecord>(
      "SELECT id, event_id, route_id, payload, idempotency_key, state, attempts, next_attempt_at, lease_until, lease_owner FROM notify.notification_outbox ORDER BY created_at DESC LIMIT 200",
    );
    return res.rows;
  }

  async appendNotificationLog(entry: NotificationLogEntry): Promise<void> {
    await this.pool.query(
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
    const res = await this.pool.query<NotificationLogEntry>(
      "SELECT outbox_id, attempt_no, outcome, provider_ref, error_category, attempted_at FROM notify.notification_logs ORDER BY attempted_at DESC LIMIT 200",
    );
    return res.rows;
  }

  async appendAcknowledgement(args: {
    readonly incidentId: string;
    readonly actorId: string;
    readonly actionNote: string;
    readonly createdAt: string;
  }): Promise<void> {
    await this.pool.query(
      "INSERT INTO notify.alert_acknowledgements (id, incident_id, actor_id, action_note, created_at) VALUES ($1,$2,$3,$4,$5)",
      [randomUUID(), args.incidentId, args.actorId, args.actionNote, args.createdAt],
    );
  }

  async appendAuditLog(entry: AuditLogEntry): Promise<void> {
    await this.pool.query(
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
    const res = await this.pool.query<AuditLogEntry>(
      "SELECT actor_id, actor_role, action, entity, redacted_before_after, created_at FROM notify.notify_audit_log ORDER BY created_at DESC LIMIT 200",
    );
    return res.rows;
  }

  async purgeHistoryBefore(cutoffIso: string): Promise<PurgeCounts> {
    return this.withTx(async (client) => {
      const finished = [...FINISHED_OUTBOX_STATES];
      await client.query(
        `CREATE TEMP TABLE purge_outbox ON COMMIT DROP AS
           SELECT o.id FROM notify.notification_outbox o JOIN notify.alert_events e ON e.id = o.event_id
            WHERE e.created_at < $1 AND o.state = ANY($2::text[])`,
        [cutoffIso, finished],
      );
      const logs = await client.query("DELETE FROM notify.notification_logs WHERE outbox_id IN (SELECT id FROM purge_outbox)");
      const outbox = await client.query("DELETE FROM notify.notification_outbox WHERE id IN (SELECT id FROM purge_outbox)");
      const events = await client.query(
        `DELETE FROM notify.alert_events e WHERE e.created_at < $1
            AND NOT EXISTS (SELECT 1 FROM notify.notification_outbox o WHERE o.event_id = e.id)`,
        [cutoffIso],
      );
      const acks = await client.query("DELETE FROM notify.alert_acknowledgements WHERE created_at < $1", [cutoffIso]);
      const incidents = await client.query(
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
