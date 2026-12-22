-- Safer matching of samples to incidents, and safer sending.
-- Safe to re-run: a new install runs it at first start and again from update.sh.
BEGIN;

-- Rows that were being sent by the old version: nobody recorded whether the message left,
-- so an operator checks them. Only on the first run (the column does not exist yet).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'notify' AND table_name = 'notification_outbox' AND column_name = 'send_started_at'
  ) THEN
    UPDATE notify.notification_outbox
       SET state = 'UNKNOWN', lease_until = NULL, lease_owner = NULL, updated_at = NOW()
     WHERE state = 'PROCESSING';
  END IF;
END $$;

ALTER TABLE notify.notification_outbox
  ADD COLUMN IF NOT EXISTS claim_token UUID,
  ADD COLUMN IF NOT EXISTS send_started_at TIMESTAMPTZ;

-- SIMULATED: a mock sender or a relay in dry-run mode handled it; nothing reached LINE.
ALTER TABLE notify.notification_outbox DROP CONSTRAINT IF EXISTS notification_outbox_state_check;
ALTER TABLE notify.notification_outbox ADD CONSTRAINT notification_outbox_state_check CHECK (
  state IN ('PENDING', 'PROCESSING', 'ACCEPTED_BY_PROVIDER', 'SIMULATED', 'RETRY_WAIT', 'UNKNOWN', 'DEAD_LETTER', 'CANCELLED')
);
ALTER TABLE notify.notification_logs DROP CONSTRAINT IF EXISTS notification_logs_outcome_check;
ALTER TABLE notify.notification_logs ADD CONSTRAINT notification_logs_outcome_check CHECK (
  outcome IN ('ACCEPTED', 'SIMULATED', 'RETRYABLE', 'REJECTED', 'UNKNOWN')
);

ALTER TABLE notify.alert_incidents ADD COLUMN IF NOT EXISTS delivery_problem TEXT;

-- Source time of the newest sample already used, per rule and scope.
CREATE TABLE IF NOT EXISTS notify.observation_watermarks (
  rule_id TEXT NOT NULL REFERENCES notify.alert_rules(id),
  scope TEXT NOT NULL,
  observed_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (rule_id, scope)
);

-- Kill switch: one row.
CREATE TABLE IF NOT EXISTS notify.sending_control (
  id SMALLINT PRIMARY KEY CHECK (id = 1),
  paused BOOLEAN NOT NULL,
  reason TEXT,
  changed_by TEXT,
  changed_at TIMESTAMPTZ
);
INSERT INTO notify.sending_control (id, paused) VALUES (1, FALSE) ON CONFLICT (id) DO NOTHING;

-- NOT VALID: applies to every new change without failing on what is already there.
ALTER TABLE notify.alert_rules DROP CONSTRAINT IF EXISTS alert_rules_hysteresis_check;
ALTER TABLE notify.alert_rules ADD CONSTRAINT alert_rules_hysteresis_check CHECK (
  threshold IS NULL OR recovery_threshold IS NULL
  OR (comparator IN ('GT', 'GTE') AND recovery_threshold <= threshold)
  OR (comparator IN ('LT', 'LTE') AND recovery_threshold >= threshold)
  OR comparator IN ('EQ', 'SCHEDULE')
) NOT VALID;

-- A destination change needs a new approval.
ALTER TABLE notify.notification_routes ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1;
CREATE OR REPLACE FUNCTION notify.route_change_needs_approval() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.channel_id, NEW.unit, NEW.severity_filter, NEW.destination_ref, NEW.sandbox)
     IS DISTINCT FROM (OLD.channel_id, OLD.unit, OLD.severity_filter, OLD.destination_ref, OLD.sandbox) THEN
    NEW.version := OLD.version + 1;
    IF NEW.approved_by IS NOT DISTINCT FROM OLD.approved_by THEN
      NEW.approved_by := NULL;
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS route_change_needs_approval ON notify.notification_routes;
CREATE TRIGGER route_change_needs_approval BEFORE UPDATE ON notify.notification_routes
  FOR EACH ROW EXECUTE FUNCTION notify.route_change_needs_approval();
ALTER TABLE notify.notification_routes DROP CONSTRAINT IF EXISTS notification_routes_approved_check;
ALTER TABLE notify.notification_routes ADD CONSTRAINT notification_routes_approved_check
  CHECK (sandbox OR NOT enabled OR approved_by IS NOT NULL) NOT VALID;

COMMIT;
