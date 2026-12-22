BEGIN;
ALTER TABLE notify.notification_routes DROP CONSTRAINT IF EXISTS notification_routes_approved_check;
DROP TRIGGER IF EXISTS route_change_needs_approval ON notify.notification_routes;
DROP FUNCTION IF EXISTS notify.route_change_needs_approval();
ALTER TABLE notify.notification_routes DROP COLUMN IF EXISTS version;
ALTER TABLE notify.alert_rules DROP CONSTRAINT IF EXISTS alert_rules_hysteresis_check;
DROP TABLE IF EXISTS notify.sending_control;
DROP TABLE IF EXISTS notify.observation_watermarks;
ALTER TABLE notify.alert_incidents DROP COLUMN IF EXISTS delivery_problem;

-- The old version has no "simulated" word and would resend rows left in PROCESSING.
UPDATE notify.notification_outbox SET state = 'CANCELLED' WHERE state = 'SIMULATED';
UPDATE notify.notification_outbox SET state = 'UNKNOWN', lease_until = NULL, lease_owner = NULL
 WHERE state = 'PROCESSING' AND send_started_at IS NOT NULL;
UPDATE notify.notification_logs
   SET outcome = 'UNKNOWN', error_category = COALESCE(error_category, 'simulated') WHERE outcome = 'SIMULATED';
ALTER TABLE notify.notification_outbox DROP CONSTRAINT IF EXISTS notification_outbox_state_check;
ALTER TABLE notify.notification_outbox ADD CONSTRAINT notification_outbox_state_check CHECK (
  state IN ('PENDING', 'PROCESSING', 'ACCEPTED_BY_PROVIDER', 'RETRY_WAIT', 'UNKNOWN', 'DEAD_LETTER', 'CANCELLED')
);
ALTER TABLE notify.notification_logs DROP CONSTRAINT IF EXISTS notification_logs_outcome_check;
ALTER TABLE notify.notification_logs ADD CONSTRAINT notification_logs_outcome_check CHECK (
  outcome IN ('ACCEPTED', 'RETRYABLE', 'REJECTED', 'UNKNOWN')
);
ALTER TABLE notify.notification_outbox DROP COLUMN IF EXISTS claim_token, DROP COLUMN IF EXISTS send_started_at;
COMMIT;
