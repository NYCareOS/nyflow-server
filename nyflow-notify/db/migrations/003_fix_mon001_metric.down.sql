BEGIN;
UPDATE notify.alert_rules
   SET metric_key = 'device_offline_sec',
       recovery_threshold = 0,
       revision = revision + 1,
       updated_at = NOW()
 WHERE id = 'MON-001' AND metric_key = 'device_heartbeat_age_sec';
COMMIT;
