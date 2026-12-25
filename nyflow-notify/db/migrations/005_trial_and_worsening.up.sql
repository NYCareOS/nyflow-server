-- Trial incidents walk the same cycle as real ones, and "worse than last told" needs the last value told.
ALTER TABLE notify.alert_incidents ADD COLUMN IF NOT EXISTS trial BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE notify.alert_incidents ADD COLUMN IF NOT EXISTS last_notified_value DOUBLE PRECISION;
