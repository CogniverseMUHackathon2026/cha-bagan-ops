-- Replay speed: a scenario replay inserts 30k request observations in one statement (COPY). The row-level
-- foreign key to scenario_runs fires one RI trigger per row (~1.7 s of a ~1.9 s insert on the demo machine).
-- The same integrity rule is enforced here once per statement instead:
--   * every inserted/updated row's run_id must exist in scenario_runs (checked over the statement's rows);
--   * a scenario run that still has request observations cannot be deleted.
-- The other observation tables keep their ordinary foreign keys (they hold a handful of rows per run).

ALTER TABLE request_observations DROP CONSTRAINT IF EXISTS request_observations_run_id_fkey;

CREATE OR REPLACE FUNCTION request_observations_run_exists() RETURNS trigger AS $$
DECLARE
  missing TEXT;
BEGIN
  SELECT n.run_id INTO missing
  FROM new_rows n
  WHERE NOT EXISTS (SELECT 1 FROM scenario_runs r WHERE r.id = n.run_id)
  LIMIT 1;
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'insert or update on request_observations violates run reference: run_id % is not in scenario_runs', missing
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS request_observations_run_fk_ins ON request_observations;
CREATE TRIGGER request_observations_run_fk_ins
  AFTER INSERT ON request_observations
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION request_observations_run_exists();

DROP TRIGGER IF EXISTS request_observations_run_fk_upd ON request_observations;
CREATE TRIGGER request_observations_run_fk_upd
  AFTER UPDATE ON request_observations
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION request_observations_run_exists();

CREATE OR REPLACE FUNCTION scenario_runs_keep_observations() RETURNS trigger AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM request_observations WHERE run_id = OLD.id) THEN
    RAISE EXCEPTION 'scenario run % still has request observations', OLD.id USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS scenario_runs_keep_observations ON scenario_runs;
CREATE TRIGGER scenario_runs_keep_observations
  BEFORE DELETE OR UPDATE OF id ON scenario_runs
  FOR EACH ROW EXECUTE FUNCTION scenario_runs_keep_observations();
