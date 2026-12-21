-- MON-001 was seeded with metric_key 'device_offline_sec', but the collector
-- emits 'device_heartbeat_age_sec' (scope INFRA), so the rule could never fire.
-- Safe to re-run: only touches the row while it still has the old key.
BEGIN;
UPDATE notify.alert_rules
   SET metric_key = 'device_heartbeat_age_sec',
       recovery_threshold = 30,
       revision = revision + 1,
       updated_at = NOW()
 WHERE id = 'MON-001' AND metric_key = 'device_offline_sec';
COMMIT;
