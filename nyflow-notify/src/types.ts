import { z } from "zod";

export const ModuleSchema = z.enum(["INSIGHT", "JOURNEY", "MONITOR"]);
export type NotifyModule = z.infer<typeof ModuleSchema>;

export const SeveritySchema = z.enum(["INFO", "WATCH", "WARNING", "CRITICAL"]);
export type Severity = z.infer<typeof SeveritySchema>;

export const QualityStatusSchema = z.enum([
  "VALID",
  "PARTIAL",
  "STALE",
  "INVALID",
  "UNAVAILABLE",
]);
export type QualityStatus = z.infer<typeof QualityStatusSchema>;

export const ComparatorSchema = z.enum(["GT", "GTE", "LT", "LTE", "EQ", "SCHEDULE"]);
export type Comparator = z.infer<typeof ComparatorSchema>;

export const IncidentStateSchema = z.enum([
  "NORMAL",
  "PENDING",
  "OPEN",
  "ACKNOWLEDGED",
  "RECOVERY_PENDING",
  "RESOLVED",
]);
export type IncidentState = z.infer<typeof IncidentStateSchema>;

export const EventTypeSchema = z.enum([
  "OPENED",
  "REMINDER",
  "ESCALATED",
  "ACKNOWLEDGED",
  "RECOVERY",
  "MANUAL_RESOLVED",
  "DATA_QUALITY",
]);
export type EventType = z.infer<typeof EventTypeSchema>;

export const OutboxStateSchema = z.enum([
  "PENDING",
  "PROCESSING",
  "ACCEPTED_BY_PROVIDER",
  /** Handled by a mock sender or a relay in dry-run mode: nothing reached LINE. */
  "SIMULATED",
  "RETRY_WAIT",
  "UNKNOWN",
  "DEAD_LETTER",
  "CANCELLED",
]);
export type OutboxState = z.infer<typeof OutboxStateSchema>;

export const RoleSchema = z.enum([
  "EXECUTIVE",
  "UNIT_LEAD",
  "QUALITY_TEAM",
  "NOTIFY_ADMIN",
  "IT_OPERATOR",
  "RESEARCH_TEAM",
]);
export type UserRole = z.infer<typeof RoleSchema>;

export const ALLOWED_ROUTINE_SOURCES = new Set<string>([
  "nyflow-insight",
  "nyflow-journey",
  "nycare-iot",
  "nyflow-monitor",
  "hiwinscan-aggregate",
]);

export const MetricSnapshotInputSchema = z.object({
  metric_key: z.string().min(1).max(80),
  scope: z.string().min(1).max(64),
  window_start: z.string().datetime({ offset: true }),
  window_end: z.string().datetime({ offset: true }),
  observed_at: z.string().datetime({ offset: true }),
  value: z.number().nullable(),
  denominator: z.number().optional(),
  sample_size: z.number().int().nonnegative().optional(),
  unit: z.string().min(1).max(32),
  source: z.string().min(1).max(64),
  quality_status: QualityStatusSchema.optional(),
  coverage: z.number().min(0).max(1),
  definition_version: z.string().min(1).max(32),
  /** The source rounds this value, so every text must say "ราว". */
  approx: z.boolean().optional(),
  /** What people may see when `value` is more exact than what may be shown. */
  display_value: z.number().optional(),
});
export type MetricSnapshotInput = z.infer<typeof MetricSnapshotInputSchema>;

export interface ValidatedMetricSnapshot {
  readonly metric_key: string;
  readonly scope: string;
  readonly window_start: string;
  readonly window_end: string;
  readonly observed_at: string;
  readonly value: number | null;
  readonly denominator: number | undefined;
  readonly sample_size: number | undefined;
  readonly unit: string;
  readonly source: string;
  readonly quality_status: QualityStatus;
  readonly quality_reasons: readonly string[];
  readonly coverage: number;
  readonly definition_version: string;
  readonly approx?: boolean | undefined;
  readonly display_value?: number | undefined;
}

export interface AlertRule {
  readonly id: string;
  readonly module: NotifyModule;
  readonly name: string;
  readonly metric_key: string;
  readonly scope: string;
  readonly comparator: Comparator;
  readonly threshold: number | null;
  readonly persistence_sec: number;
  readonly recovery_threshold: number | null;
  readonly recovery_sec: number;
  readonly cooldown_sec: number;
  readonly severity: Severity;
  readonly enabled: boolean;
  readonly dry_run: boolean;
  readonly data_available: boolean;
  readonly unavailable_reason: string | null;
  readonly revision: number;
}

export interface AlertIncident {
  readonly id: string;
  readonly rule_id: string;
  readonly scope: string;
  readonly state: IncidentState;
  readonly severity: Severity;
  readonly breach_started_at: string | null;
  readonly opened_at: string | null;
  readonly acknowledged_at: string | null;
  readonly recovery_started_at: string | null;
  readonly resolved_at: string | null;
  readonly resolution_reason: string | null;
  readonly last_valid_observed_at: string | null;
  readonly last_notified_at: string | null;
  readonly data_stale: boolean;
  /** Set when the incident could not be put in the send queue; shown on the console. */
  readonly delivery_problem?: DeliveryProblem | null;
  /** Opened while its rule was in trial mode: recorded only, never sent. */
  readonly trial?: boolean;
  readonly last_notified_value?: number | null;
}

export type DeliveryProblem = "no_route" | "privacy_blocked";

export interface AlertEvent {
  readonly id: string;
  readonly incident_id: string;
  readonly event_type: EventType;
  readonly metric_snapshot_ref: Record<string, unknown>;
  readonly rule_revision: number;
  readonly dedup_key: string;
  readonly created_at: string;
}

export interface NotificationRoute {
  readonly id: string;
  readonly channel_id: string;
  readonly unit: string;
  readonly severity_filter: readonly Severity[];
  readonly destination_ref: string;
  readonly approved_by: string | null;
  readonly sandbox: boolean;
  readonly enabled: boolean;
  /** Goes up every time the destination, channel, unit, severity or sandbox flag changes. */
  readonly version?: number;
  readonly channel_enabled?: boolean;
}

export interface OutboxRecord {
  readonly id: string;
  readonly event_id: string;
  readonly route_id: string;
  readonly payload: OutboundPayload;
  readonly idempotency_key: string;
  readonly state: OutboxState;
  readonly attempts: number;
  readonly next_attempt_at: string;
  readonly lease_until: string | null;
  readonly lease_owner: string | null;
  /** Fencing token of the current claim; a worker that lost its lease no longer matches it. */
  readonly claim_token?: string | null;
  /** Saved before the message leaves; if the lease then expires, the result is unknown. */
  readonly send_started_at?: string | null;
  /** Why a waiting row is not being sent; filled in when the queue is read. */
  readonly hold_reason?: HoldReason | null;
}

export type HoldReason =
  | "sending_paused"
  | "channel_disabled"
  | "route_disabled"
  | "rule_disabled"
  | "rule_dry_run";

/** Kill switch for all outbound messages. */
export interface SendingControl {
  readonly paused: boolean;
  readonly reason: string | null;
  readonly changed_by: string | null;
  readonly changed_at: string | null;
}

export type ReminderReason = "time" | "worse";

export interface LineFlexText {
  readonly type: "text";
  readonly text: string;
  readonly color?: string | undefined;
  readonly size?: "xxs" | "xs" | "sm" | "md" | "lg" | "xl" | undefined;
  readonly weight?: "regular" | "bold" | undefined;
  readonly wrap?: boolean | undefined;
  readonly align?: "start" | "end" | "center" | undefined;
  readonly flex?: number | undefined;
  readonly margin?: "none" | "xs" | "sm" | "md" | "lg" | undefined;
}

export interface LineFlexSeparator {
  readonly type: "separator";
  readonly margin?: "none" | "xs" | "sm" | "md" | "lg" | undefined;
  readonly color?: string | undefined;
}

export interface LineFlexButton {
  readonly type: "button";
  readonly style: "primary" | "secondary" | "link";
  readonly color?: string | undefined;
  readonly height?: "sm" | "md" | undefined;
  readonly action: {
    readonly type: "uri";
    readonly label: string;
    readonly uri: string;
  };
}

export type LineFlexComponent = LineFlexText | LineFlexSeparator | LineFlexButton | LineFlexBox;

export interface LineFlexBox {
  readonly type: "box";
  readonly layout: "vertical" | "horizontal";
  readonly backgroundColor?: string | undefined;
  readonly spacing?: "none" | "xs" | "sm" | "md" | "lg" | undefined;
  readonly margin?: "none" | "xs" | "sm" | "md" | "lg" | undefined;
  readonly paddingAll?: string | undefined;
  readonly contents: readonly LineFlexComponent[];
}

export interface LineFlexBubble {
  readonly type: "bubble";
  readonly header?: LineFlexBox | undefined;
  readonly body: LineFlexBox;
  readonly footer?: LineFlexBox | undefined;
}

export interface LineFlexMessage {
  readonly type: "flex";
  readonly altText: string;
  readonly contents: LineFlexBubble;
}

export interface OutboundPayload {
  readonly text: string;
  /** Structured LINE Flex card for open alerts and Daily Brief; omitted for RECOVERY. */
  readonly flex?: LineFlexMessage | undefined;
  readonly module: NotifyModule;
  readonly severity: Severity;
  readonly incident_id: string;
  readonly event_type: EventType;
  readonly dry_run: boolean;
}

export interface NotificationLogEntry {
  readonly outbox_id: string;
  readonly attempt_no: number;
  readonly outcome: "ACCEPTED" | "SIMULATED" | "RETRYABLE" | "REJECTED" | "UNKNOWN";
  readonly provider_ref: string | null;
  readonly error_category: string | null;
  readonly attempted_at: string;
}

export interface AuditLogEntry {
  readonly actor_id: string;
  readonly actor_role: UserRole;
  readonly action: string;
  readonly entity: string;
  readonly redacted_before_after: Record<string, unknown>;
  readonly created_at: string;
}

export interface Actor {
  readonly id: string;
  readonly role: UserRole;
  readonly units?: readonly string[];
}

export type ProviderSendResult =
  | { readonly kind: "accepted"; readonly providerRef: string }
  | { readonly kind: "simulated"; readonly providerRef: string }
  | {
      readonly kind: "retryable";
      readonly errorCategory: string;
      readonly retryAfterSec?: number;
    }
  | { readonly kind: "rejected"; readonly errorCategory: string }
  | { readonly kind: "unknown"; readonly errorCategory: string };

export interface NotifyLogger {
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

export const noopLogger: NotifyLogger = {
  info() {},
  warn() {},
  error() {},
};
