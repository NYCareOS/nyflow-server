-- Seed MVP alert rules (PRD Section 5)
-- ALL rules start disabled + dry_run=TRUE until hospital unit owners sign off.
-- JRN-001 and JRN-002 are explicitly flagged data_available=FALSE per Phase 0 Discovery.

BEGIN;

INSERT INTO notify.alert_rules (
  id, module, name, metric_key, scope, comparator, threshold,
  persistence_sec, recovery_threshold, recovery_sec, cooldown_sec,
  severity, enabled, dry_run, data_available, unavailable_reason, revision
) VALUES
  (
    'INS-001', 'INSIGHT', 'Daily Hospital Brief 08:00', 'daily_hospital_brief', 'HOSPITAL',
    'SCHEDULE', NULL, 0, NULL, 0, 86400,
    'INFO', FALSE, TRUE, TRUE, NULL, 1
  ),
  (
    'INS-002', 'INSIGHT', 'Bed Occupancy >= 90%', 'bed_occupancy_pct', 'IPD',
    'GTE', 90, 600, 85, 600, 900,
    'WARNING', FALSE, TRUE, TRUE, NULL, 1
  ),
  (
    'JRN-001', 'JOURNEY', 'OPD Waiting Count > 40', 'opd_waiting_count', 'OPD',
    'GT', 40, 300, 35, 300, 900,
    'WARNING', FALSE, TRUE, FALSE,
    'Phase 0: pending verified live snapshot query for q4u_queue/ovst waiting definition', 1
  ),
  (
    'JRN-002', 'JOURNEY', 'ER Overdue Count by ESI >= 1', 'er_overdue_count', 'ER',
    'GTE', 1, 0, 0, 300, 900,
    'CRITICAL', FALSE, TRUE, FALSE,
    'Phase 0: pending verified HIWIN arrival/triage/first_md_contact timestamps; NFC research data prohibited', 1
  ),
  (
    'MON-001', 'MONITOR', 'Device Heartbeat Offline (90s) or Data Stale', 'device_heartbeat_age_sec', 'INFRA',
    'GTE', 90, 0, 30, 60, 900,
    'WARNING', FALSE, TRUE, TRUE, NULL, 1
  )
ON CONFLICT (id) DO NOTHING;

INSERT INTO notify.notification_channels (id, provider, secret_ref, enabled)
VALUES
  ('ch-mock-sandbox', 'MOCK', 'MOCK_SANDBOX_REF', TRUE)
ON CONFLICT (id) DO NOTHING;

INSERT INTO notify.notification_routes (id, channel_id, unit, severity_filter, destination_ref, approved_by, sandbox, enabled)
VALUES
  ('rt-sandbox-exec', 'ch-mock-sandbox', 'HOSPITAL', ARRAY['INFO','WATCH','WARNING','CRITICAL'], 'sandbox:hospital-brief', NULL, TRUE, TRUE),
  ('rt-sandbox-ipd', 'ch-mock-sandbox', 'IPD', ARRAY['WARNING','CRITICAL'], 'sandbox:ipd-ops', NULL, TRUE, TRUE),
  ('rt-sandbox-infra', 'ch-mock-sandbox', 'INFRA', ARRAY['WARNING','CRITICAL'], 'sandbox:it-ops', NULL, TRUE, TRUE)
ON CONFLICT (id) DO NOTHING;

INSERT INTO notify.notification_schedules (id, rule_id, timezone, schedule_spec, enabled)
VALUES
  ('sch-ins-001', 'INS-001', 'Asia/Bangkok', '0 8 * * *', FALSE)
ON CONFLICT (id) DO NOTHING;

COMMIT;
