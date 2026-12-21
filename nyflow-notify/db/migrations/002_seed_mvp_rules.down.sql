-- Rollback for 002_seed_mvp_rules.up.sql

BEGIN;
DELETE FROM notify.notification_schedules WHERE id = 'sch-ins-001';
DELETE FROM notify.notification_routes WHERE id IN ('rt-sandbox-exec', 'rt-sandbox-ipd', 'rt-sandbox-infra');
DELETE FROM notify.notification_channels WHERE id = 'ch-mock-sandbox';
DELETE FROM notify.alert_rules WHERE id IN ('INS-001', 'INS-002', 'JRN-001', 'JRN-002', 'MON-001');
COMMIT;
