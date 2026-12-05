-- Append-only history, part 2: TRUNCATE. 001/002 refuse UPDATE and DELETE on the two history tables with row-level
-- triggers, but TRUNCATE fires no row trigger, so `TRUNCATE incident_events` (or a TRUNCATE ... CASCADE that reaches
-- them) would silently wipe the event store and the audit trail. A statement-level BEFORE TRUNCATE trigger closes that.
-- The trigger functions of 001/002 already raise "<table> is append-only: <TG_OP> is not allowed"; TG_OP is
-- 'TRUNCATE' here, so the message names the operation.
--
-- Not covered by triggers (stated, not hidden): the table owner can still DROP the trigger or the table. The app connects
-- as the owner in the local setup; a deployment should run the app as a role that does not own these tables.

DROP TRIGGER IF EXISTS history_events_no_truncate ON history_events;
CREATE TRIGGER history_events_no_truncate
  BEFORE TRUNCATE ON history_events
  FOR EACH STATEMENT EXECUTE FUNCTION history_events_append_only();

DROP TRIGGER IF EXISTS incident_events_no_truncate ON incident_events;
CREATE TRIGGER incident_events_no_truncate
  BEFORE TRUNCATE ON incident_events
  FOR EACH STATEMENT EXECUTE FUNCTION incident_events_append_only();
