-- Trial incidents would look real to the older version, so they are closed first.
UPDATE notify.alert_incidents SET state = 'RESOLVED', resolved_at = NOW(), resolution_reason = 'trial_removed'
 WHERE trial AND state IN ('PENDING','OPEN','ACKNOWLEDGED','RECOVERY_PENDING');
ALTER TABLE notify.alert_incidents DROP COLUMN IF EXISTS last_notified_value;
ALTER TABLE notify.alert_incidents DROP COLUMN IF EXISTS trial;
