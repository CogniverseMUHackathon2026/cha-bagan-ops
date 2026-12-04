-- Incidents: event-sourced (incident_events, append-only, per-incident sequence) with a CQRS read model
-- (incidents), plus idempotency keys, the transactional outbox, platform settings, the worker heartbeat
-- and the two remediation adapters' state (simulated cluster objects, Git pull requests).

-- ---------- event store ----------
CREATE TABLE IF NOT EXISTS incident_events (
  seq          BIGSERIAL PRIMARY KEY,
  incident_id  TEXT NOT NULL,
  -- Per-incident sequence, 1..n. UNIQUE gives optimistic concurrency: two writers that read the same
  -- version cannot both append the next one.
  version      INTEGER NOT NULL,
  id           TEXT NOT NULL UNIQUE,
  event_type   TEXT NOT NULL,
  actor        JSONB NOT NULL,
  -- Event time on the incident's own clock (scenario time), in epoch ms.
  ts_ms        BIGINT NOT NULL,
  recorded_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  payload      JSONB NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (incident_id, version)
);
CREATE INDEX IF NOT EXISTS incident_events_type_idx ON incident_events (event_type);

CREATE OR REPLACE FUNCTION incident_events_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'incident_events is append-only: % is not allowed', TG_OP;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS incident_events_no_change ON incident_events;
CREATE TRIGGER incident_events_no_change
  BEFORE UPDATE OR DELETE ON incident_events
  FOR EACH ROW EXECUTE FUNCTION incident_events_append_only();

-- ---------- read model (projection, rebuilt by folding incident_events) ----------
CREATE SEQUENCE IF NOT EXISTS incident_number_seq;

CREATE TABLE IF NOT EXISTS incidents (
  id               TEXT PRIMARY KEY,
  number           INTEGER NOT NULL UNIQUE,
  run_id           TEXT NOT NULL UNIQUE REFERENCES scenario_runs(id),
  scenario_id      TEXT NOT NULL,
  service          TEXT,
  summary          TEXT NOT NULL,
  status           TEXT NOT NULL,
  severity         TEXT,
  severity_reason  TEXT,
  version          INTEGER NOT NULL DEFAULT 0,
  -- Folded IncidentState without its event list (the events live in incident_events).
  state            JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- Anchor of the incident clock: scenario evaluation time ↔ wall time of the replay.
  clock_anchor_ms  BIGINT NOT NULL,
  wall_anchor      TIMESTAMPTZ NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS incidents_status_idx ON incidents (status);

-- Which runs were triaged and why (so the lazy list does not re-analyse runs that needed no incident).
CREATE TABLE IF NOT EXISTS run_triage (
  run_id       TEXT PRIMARY KEY REFERENCES scenario_runs(id),
  incident_id  TEXT,
  decision     TEXT NOT NULL,
  reason       TEXT NOT NULL,
  at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Remediation plans (the full ladder; plan_proposed events reference them by id).
CREATE TABLE IF NOT EXISTS remediation_plans (
  id           TEXT PRIMARY KEY,
  incident_id  TEXT NOT NULL REFERENCES incidents(id),
  digest       TEXT NOT NULL,
  plan         JSONB NOT NULL,
  actor        TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS remediation_plans_incident_idx ON remediation_plans (incident_id, created_at);

-- ---------- idempotency (shared by every API instance) ----------
CREATE TABLE IF NOT EXISTS idempotency_keys (
  key          TEXT PRIMARY KEY,
  incident_id  TEXT,
  action_id    TEXT NOT NULL,
  args_digest  TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('IN_PROGRESS', 'DONE')),
  outcome      JSONB,
  actor        JSONB NOT NULL,
  first_at_ms  BIGINT NOT NULL,
  replays      JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------- transactional outbox ----------
CREATE TABLE IF NOT EXISTS outbox (
  id             BIGSERIAL PRIMARY KEY,
  topic          TEXT NOT NULL,           -- notification | saga_step
  aggregate_id   TEXT NOT NULL,
  dedupe_key     TEXT UNIQUE,
  payload        JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  available_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  dispatched_at  TIMESTAMPTZ,
  dispatched_by  TEXT,
  attempts       INTEGER NOT NULL DEFAULT 0,
  last_error     TEXT
);
CREATE INDEX IF NOT EXISTS outbox_pending_idx ON outbox (available_at, id) WHERE dispatched_at IS NULL;

-- Delivered notifications: UNIQUE(outbox_id) makes delivery exactly-once even if a worker crashes mid-batch.
CREATE TABLE IF NOT EXISTS notifications (
  id          BIGSERIAL PRIMARY KEY,
  outbox_id   BIGINT NOT NULL UNIQUE REFERENCES outbox(id),
  channel     TEXT NOT NULL,
  subject     TEXT NOT NULL,
  body        TEXT NOT NULL,
  entity_id   TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------- settings and heartbeat ----------
CREATE TABLE IF NOT EXISTS platform_settings (
  key         TEXT PRIMARY KEY,
  value       JSONB NOT NULL,
  updated_by  TEXT NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO platform_settings (key, value, updated_by) VALUES
  ('autonomy', '"L2"'::jsonb, 'system'),
  ('kill_switch', 'false'::jsonb, 'system')
ON CONFLICT (key) DO NOTHING;

CREATE TABLE IF NOT EXISTS worker_heartbeats (
  worker_id  TEXT PRIMARY KEY,
  beat_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  info       JSONB NOT NULL DEFAULT '{}'::jsonb
);

-- ---------- remediation adapters ----------
-- Simulated cluster: live value of one field of one mesh object, per scenario run (seeded from its revisions).
CREATE TABLE IF NOT EXISTS sim_cluster_objects (
  run_id      TEXT NOT NULL,
  object_ref  TEXT NOT NULL,            -- e.g. DestinationRule/ledger-service
  field       TEXT NOT NULL,
  value       TEXT NOT NULL,
  version     INTEGER NOT NULL DEFAULT 1,
  updated_by  TEXT NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, object_ref, field)
);

-- Every change applied to the simulated cluster (keyed, so a replayed key never applies twice; undo restores `before`).
CREATE TABLE IF NOT EXISTS sim_cluster_changes (
  id               BIGSERIAL PRIMARY KEY,
  run_id           TEXT NOT NULL,
  idempotency_key  TEXT NOT NULL,
  object_ref       TEXT NOT NULL,
  field            TEXT NOT NULL,
  before           TEXT,
  after            TEXT NOT NULL,
  channel          TEXT NOT NULL,       -- live_cluster | gitops_sync | mesh_runtime | undo
  at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (run_id, idempotency_key, object_ref, field)
);

-- Git pull requests opened by the Git remediation adapter (simulated forge: CI, merge and GitOps sync).
CREATE TABLE IF NOT EXISTS git_pull_requests (
  number           SERIAL PRIMARY KEY,
  run_id           TEXT NOT NULL,
  incident_id      TEXT NOT NULL,
  action_id        TEXT NOT NULL,
  idempotency_key  TEXT NOT NULL UNIQUE,
  repository       TEXT NOT NULL,
  path             TEXT NOT NULL,
  branch           TEXT NOT NULL,
  title            TEXT NOT NULL,
  body             TEXT NOT NULL,
  reverts_commit   TEXT NOT NULL,
  diff             JSONB NOT NULL,      -- [{field, from, to}]
  status           TEXT NOT NULL CHECK (status IN ('open', 'ci_passed', 'ci_failed', 'merged', 'synced', 'closed', 'reverted')),
  ci_log           JSONB NOT NULL DEFAULT '[]'::jsonb,
  merge_sha        TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
