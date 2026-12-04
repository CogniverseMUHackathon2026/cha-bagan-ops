-- Initial schema: versioned config, scenario runs with their observations, append-only history.

CREATE TABLE IF NOT EXISTS platform_config (
  version     SERIAL PRIMARY KEY,
  config      JSONB NOT NULL,
  actor       TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS scenario_runs (
  id               TEXT PRIMARY KEY,
  scenario_id      TEXT NOT NULL,
  title            TEXT NOT NULL,
  description      TEXT NOT NULL DEFAULT '',
  seed             INTEGER,
  window_start     TIMESTAMPTZ NOT NULL,
  window_end       TIMESTAMPTZ NOT NULL,
  evaluation_time  TIMESTAMPTZ NOT NULL,
  context          JSONB NOT NULL DEFAULT '{}'::jsonb,
  started_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS scenario_runs_started_idx ON scenario_runs (started_at DESC);

CREATE TABLE IF NOT EXISTS request_observations (
  run_id          TEXT NOT NULL REFERENCES scenario_runs(id),
  id              TEXT NOT NULL,
  ts              TIMESTAMPTZ NOT NULL,
  route           TEXT NOT NULL,
  service         TEXT NOT NULL,
  outcome         TEXT NOT NULL CHECK (outcome IN ('success', 'error')),
  attempt_number  INTEGER NOT NULL,
  is_canary       BOOLEAN NOT NULL,
  mesh_rejected   BOOLEAN NOT NULL,
  latency_ms      INTEGER NOT NULL,
  status_code     INTEGER,
  response_flags  TEXT,
  request_id      TEXT,
  merchant_id     TEXT,
  pod             TEXT,
  PRIMARY KEY (run_id, id)
);

CREATE TABLE IF NOT EXISTS metric_series (
  run_id        TEXT NOT NULL REFERENCES scenario_runs(id),
  id            TEXT NOT NULL,
  name          TEXT NOT NULL,
  labels        JSONB NOT NULL DEFAULT '{}'::jsonb,
  window_start  TIMESTAMPTZ NOT NULL,
  window_end    TIMESTAMPTZ NOT NULL,
  value         DOUBLE PRECISION NOT NULL,
  PRIMARY KEY (run_id, id)
);

CREATE TABLE IF NOT EXISTS log_lines (
  run_id    TEXT NOT NULL REFERENCES scenario_runs(id),
  id        TEXT NOT NULL,
  ts        TIMESTAMPTZ NOT NULL,
  service   TEXT NOT NULL,
  level     TEXT NOT NULL,
  message   TEXT NOT NULL,
  trace_id  TEXT,
  PRIMARY KEY (run_id, id)
);

CREATE TABLE IF NOT EXISTS trace_spans (
  run_id          TEXT NOT NULL REFERENCES scenario_runs(id),
  id              TEXT NOT NULL,
  trace_id        TEXT NOT NULL,
  span_id         TEXT NOT NULL,
  parent_span_id  TEXT,
  service         TEXT NOT NULL,
  span_kind       TEXT NOT NULL,
  status_code     INTEGER,
  attributes      JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (run_id, id)
);

CREATE TABLE IF NOT EXISTS config_revisions (
  run_id            TEXT NOT NULL REFERENCES scenario_runs(id),
  id                TEXT NOT NULL,
  source            TEXT NOT NULL,
  repository        TEXT NOT NULL,
  path              TEXT NOT NULL,
  object_kind       TEXT NOT NULL,
  object_name       TEXT NOT NULL,
  field             TEXT NOT NULL,
  previous_value    TEXT NOT NULL,
  current_value     TEXT NOT NULL,
  commit_sha        TEXT NOT NULL,
  author            TEXT NOT NULL,
  author_kind       TEXT NOT NULL,
  merged_by         TEXT,
  committed_at      TIMESTAMPTZ NOT NULL,
  merged_at         TIMESTAMPTZ,
  synced_at         TIMESTAMPTZ,
  message           TEXT NOT NULL,
  is_emergency      BOOLEAN NOT NULL,
  change_record_id  TEXT,
  PRIMARY KEY (run_id, id)
);

-- Append-only event store: history, audit and (later) agent trajectories are rebuilt from it.
CREATE TABLE IF NOT EXISTS history_events (
  seq         BIGSERIAL PRIMARY KEY,
  id          TEXT NOT NULL UNIQUE,
  entity_id   TEXT NOT NULL,
  event_type  TEXT NOT NULL,
  actor       TEXT NOT NULL,
  ts          TIMESTAMPTZ NOT NULL DEFAULT now(),
  payload     JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS history_events_entity_idx ON history_events (entity_id, seq);

CREATE OR REPLACE FUNCTION history_events_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'history_events is append-only: % is not allowed', TG_OP;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS history_events_no_change ON history_events;
CREATE TRIGGER history_events_no_change
  BEFORE UPDATE OR DELETE ON history_events
  FOR EACH ROW EXECUTE FUNCTION history_events_append_only();
