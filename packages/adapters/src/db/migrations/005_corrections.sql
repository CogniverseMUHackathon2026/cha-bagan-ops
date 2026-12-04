-- R14 operator corrections: a human's correction on one incident, stored so later incidents with the same
-- mechanism reuse it (visibly). One row per correction; the full record is kept in `body` and the fields the
-- store is queried by (kind, incident, service, target object, failure mode) are columns with indexes.
CREATE TABLE IF NOT EXISTS operator_corrections (
  id              TEXT PRIMARY KEY,                -- idempotent by id: recording the same id twice keeps the first
  incident_id     TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('attribution_corrected', 'candidate_rejected', 'exclusion_explained')),
  actor           JSONB NOT NULL,                  -- {id, role}
  at_ms           BIGINT NOT NULL,
  rationale       TEXT NOT NULL CHECK (length(btrim(rationale)) > 0),
  service         TEXT,
  match_mode      TEXT,                            -- NULL = applies to any failure mode
  match_upstream  TEXT,
  target_kind     TEXT,                            -- correctCause or rejected object
  target_name     TEXT,
  target_field    TEXT,
  exclusion_rule  TEXT,
  body            JSONB NOT NULL,                  -- the OperatorCorrection as recorded
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS operator_corrections_incident_idx ON operator_corrections (incident_id);
CREATE INDEX IF NOT EXISTS operator_corrections_service_idx ON operator_corrections (service, at_ms);
CREATE INDEX IF NOT EXISTS operator_corrections_target_idx ON operator_corrections (target_name, target_kind);
CREATE INDEX IF NOT EXISTS operator_corrections_mode_idx ON operator_corrections (kind, match_mode);
