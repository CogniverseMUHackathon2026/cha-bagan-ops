-- Real remediation of live feeds (demo-mesh): when an approved fix is executed on an incident of a live feed, the
-- platform records an order here; the live system's remediator pulls pending orders, applies the revert to the real
-- system and reports the result. One order per execution (idempotency_key); a finished order never changes again.

CREATE SEQUENCE IF NOT EXISTS live_remediation_seq;

CREATE TABLE IF NOT EXISTS live_remediations (
  id                  TEXT PRIMARY KEY DEFAULT ('LRM-' || lpad(nextval('live_remediation_seq')::text, 6, '0')),
  feed                TEXT NOT NULL,
  incident_id         TEXT NOT NULL REFERENCES incidents(id),
  run_id              TEXT NOT NULL REFERENCES scenario_runs(id),
  action_id           TEXT NOT NULL,
  idempotency_key     TEXT NOT NULL UNIQUE,
  channel             TEXT NOT NULL,
  level               TEXT NOT NULL,
  revision_id         TEXT,
  object_kind         TEXT NOT NULL,
  object_name         TEXT NOT NULL,
  field               TEXT NOT NULL,
  from_value          TEXT NOT NULL,
  to_value            TEXT NOT NULL,
  approved_by         TEXT,
  actor               TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'applied', 'failed')),
  detail              TEXT NOT NULL DEFAULT '',
  revert_revision_id  TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at         TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS live_remediations_feed_status_idx ON live_remediations (feed, status, created_at);
CREATE INDEX IF NOT EXISTS live_remediations_incident_idx ON live_remediations (incident_id, created_at);
