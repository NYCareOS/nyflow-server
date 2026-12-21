-- NYFlow Notify V1.0 — Phase 1 Foundation Schema
-- Routine Zone ONLY. Isolated from Research (opd-timer) DB.
-- All timestamps stored in UTC (TIMESTAMPTZ); display/scheduling uses Asia/Bangkok.

BEGIN;

CREATE SCHEMA IF NOT EXISTS notify;

-- 1. alert_rules
CREATE TABLE IF NOT EXISTS notify.alert_rules (
  id TEXT PRIMARY KEY,
  module TEXT NOT NULL CHECK (module IN ('INSIGHT', 'JOURNEY', 'MONITOR')),
  name TEXT NOT NULL,
  metric_key TEXT NOT NULL,
  scope TEXT NOT NULL,
  comparator TEXT NOT NULL CHECK (comparator IN ('GT', 'GTE', 'LT', 'LTE', 'EQ', 'SCHEDULE')),
  threshold DOUBLE PRECISION,
  persistence_sec INTEGER NOT NULL DEFAULT 0 CHECK (persistence_sec >= 0),
  recovery_threshold DOUBLE PRECISION,
  recovery_sec INTEGER NOT NULL DEFAULT 0 CHECK (recovery_sec >= 0),
  cooldown_sec INTEGER NOT NULL DEFAULT 900 CHECK (cooldown_sec >= 0),
  severity TEXT NOT NULL CHECK (severity IN ('INFO', 'WATCH', 'WARNING', 'CRITICAL')),
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  dry_run BOOLEAN NOT NULL DEFAULT TRUE,
  data_available BOOLEAN NOT NULL DEFAULT TRUE,
  unavailable_reason TEXT,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. alert_incidents
-- Partial unique index enforces at most ONE active incident per (rule_id, scope)
CREATE TABLE IF NOT EXISTS notify.alert_incidents (
  id UUID PRIMARY KEY,
  rule_id TEXT NOT NULL REFERENCES notify.alert_rules(id),
  scope TEXT NOT NULL,
  state TEXT NOT NULL CHECK (
    state IN ('NORMAL', 'PENDING', 'OPEN', 'ACKNOWLEDGED', 'RECOVERY_PENDING', 'RESOLVED')
  ),
  severity TEXT NOT NULL CHECK (severity IN ('INFO', 'WATCH', 'WARNING', 'CRITICAL')),
  breach_started_at TIMESTAMPTZ,
  opened_at TIMESTAMPTZ,
  acknowledged_at TIMESTAMPTZ,
  recovery_started_at TIMESTAMPTZ,
  resolved_at TIMESTAMPTZ,
  resolution_reason TEXT,
  last_valid_observed_at TIMESTAMPTZ,
  last_notified_at TIMESTAMPTZ,
  data_stale BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_alert_incidents_active_rule_scope
  ON notify.alert_incidents (rule_id, scope)
  WHERE state IN ('PENDING', 'OPEN', 'ACKNOWLEDGED', 'RECOVERY_PENDING');

-- 3. alert_events
CREATE TABLE IF NOT EXISTS notify.alert_events (
  id UUID PRIMARY KEY,
  incident_id UUID NOT NULL REFERENCES notify.alert_incidents(id),
  event_type TEXT NOT NULL CHECK (
    event_type IN ('OPENED', 'REMINDER', 'ESCALATED', 'ACKNOWLEDGED', 'RECOVERY', 'MANUAL_RESOLVED', 'DATA_QUALITY')
  ),
  metric_snapshot_ref JSONB NOT NULL,
  rule_revision INTEGER NOT NULL CHECK (rule_revision >= 1),
  dedup_key TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 4. notification_channels
-- secret_ref stores a secret store key name ONLY, never raw token values
CREATE TABLE IF NOT EXISTS notify.notification_channels (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('MOCK', 'DRYRUN', 'MOPH_NOTIFY')),
  secret_ref TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 5. notification_routes
CREATE TABLE IF NOT EXISTS notify.notification_routes (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL REFERENCES notify.notification_channels(id),
  unit TEXT NOT NULL,
  severity_filter TEXT[] NOT NULL DEFAULT ARRAY['INFO', 'WATCH', 'WARNING', 'CRITICAL'],
  destination_ref TEXT NOT NULL,
  approved_by TEXT,
  sandbox BOOLEAN NOT NULL DEFAULT TRUE,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 6. notification_templates
CREATE TABLE IF NOT EXISTS notify.notification_templates (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL,
  locale TEXT NOT NULL DEFAULT 'th-TH',
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  body TEXT NOT NULL,
  allowed_variables TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (key, locale, version)
);

-- 7. notification_outbox
CREATE TABLE IF NOT EXISTS notify.notification_outbox (
  id UUID PRIMARY KEY,
  event_id UUID NOT NULL REFERENCES notify.alert_events(id),
  route_id TEXT NOT NULL REFERENCES notify.notification_routes(id),
  payload JSONB NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK (
    state IN ('PENDING', 'PROCESSING', 'ACCEPTED_BY_PROVIDER', 'RETRY_WAIT', 'UNKNOWN', 'DEAD_LETTER', 'CANCELLED')
  ),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  lease_until TIMESTAMPTZ,
  lease_owner TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_outbox_claimable
  ON notify.notification_outbox (next_attempt_at)
  WHERE state IN ('PENDING', 'RETRY_WAIT');

CREATE INDEX IF NOT EXISTS idx_outbox_expired_lease
  ON notify.notification_outbox (lease_until)
  WHERE state = 'PROCESSING';

-- 8. notification_logs (retention target: 90 days pending hospital approval)
CREATE TABLE IF NOT EXISTS notify.notification_logs (
  id BIGSERIAL PRIMARY KEY,
  outbox_id UUID NOT NULL REFERENCES notify.notification_outbox(id),
  attempt_no INTEGER NOT NULL CHECK (attempt_no >= 1),
  outcome TEXT NOT NULL CHECK (outcome IN ('ACCEPTED', 'RETRYABLE', 'REJECTED', 'UNKNOWN')),
  provider_ref TEXT,
  error_category TEXT,
  attempted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 9. notification_schedules
CREATE TABLE IF NOT EXISTS notify.notification_schedules (
  id TEXT PRIMARY KEY,
  rule_id TEXT NOT NULL REFERENCES notify.alert_rules(id),
  timezone TEXT NOT NULL DEFAULT 'Asia/Bangkok',
  schedule_spec TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  last_period_key TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 10. alert_acknowledgements
CREATE TABLE IF NOT EXISTS notify.alert_acknowledgements (
  id UUID PRIMARY KEY,
  incident_id UUID NOT NULL REFERENCES notify.alert_incidents(id),
  actor_id TEXT NOT NULL,
  action_note TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 11. notify_audit_log (secrets MUST be redacted before insert)
CREATE TABLE IF NOT EXISTS notify.notify_audit_log (
  id BIGSERIAL PRIMARY KEY,
  actor_id TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  entity TEXT NOT NULL,
  redacted_before_after JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMIT;
