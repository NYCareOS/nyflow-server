-- Rollback for 001_notify_schema.up.sql
-- Drops only the isolated `notify` schema; does not touch any other Routine or Research schema.

BEGIN;
DROP SCHEMA IF EXISTS notify CASCADE;
COMMIT;
