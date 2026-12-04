-- GitOps integration: Git host connections (credentials encrypted, owner-scoped), connected repositories, scans and
-- findings, field-level commit history cache, AI analyses and recommendations, Git remediations (the R11 saga's
-- durable state, one per recommendation and idempotency key), approvals and an append-only event log.

CREATE TABLE IF NOT EXISTS gitops_connections (
  id                TEXT PRIMARY KEY,
  owner_id          TEXT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  provider          TEXT NOT NULL CHECK (provider IN ('github', 'local')),
  account_login     TEXT NOT NULL,
  access            TEXT NOT NULL DEFAULT 'read' CHECK (access IN ('read', 'write')),
  scopes            JSONB NOT NULL DEFAULT '[]',
  token_ciphertext  TEXT,
  token_expires_at  TIMESTAMPTZ,
  status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'expired', 'error')),
  last_error        TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS gitops_connections_owner ON gitops_connections (owner_id);

CREATE TABLE IF NOT EXISTS gitops_repositories (
  id             TEXT PRIMARY KEY,
  owner_id       TEXT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  connection_id  TEXT NOT NULL REFERENCES gitops_connections(id) ON DELETE CASCADE,
  provider       TEXT NOT NULL,
  full_name      TEXT NOT NULL,
  default_branch TEXT NOT NULL,
  branch         TEXT NOT NULL,
  private        BOOLEAN NOT NULL DEFAULT true,
  url            TEXT NOT NULL,
  settings       JSONB NOT NULL DEFAULT '{}',
  last_sync_at   TIMESTAMPTZ,
  last_scan_id   TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (owner_id, provider, full_name)
);

CREATE TABLE IF NOT EXISTS gitops_scans (
  id            TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL REFERENCES gitops_repositories(id) ON DELETE CASCADE,
  owner_id      TEXT NOT NULL,
  branch        TEXT NOT NULL,
  commit_sha    TEXT,
  status        TEXT NOT NULL CHECK (status IN ('running', 'done', 'failed')),
  summary       JSONB NOT NULL DEFAULT '{}',
  error         TEXT,
  started_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at   TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS gitops_scans_repo ON gitops_scans (repository_id, started_at DESC);

CREATE TABLE IF NOT EXISTS gitops_findings (
  scan_id       TEXT NOT NULL REFERENCES gitops_scans(id) ON DELETE CASCADE,
  id            TEXT NOT NULL,
  repository_id TEXT NOT NULL,
  owner_id      TEXT NOT NULL,
  severity      TEXT NOT NULL,
  category      TEXT NOT NULL,
  path          TEXT NOT NULL,
  data          JSONB NOT NULL,
  PRIMARY KEY (scan_id, id)
);

-- Commits are immutable: their field changes are computed once per repository and sha.
CREATE TABLE IF NOT EXISTS gitops_commits (
  repository_id TEXT NOT NULL REFERENCES gitops_repositories(id) ON DELETE CASCADE,
  sha           TEXT NOT NULL,
  committed_at  TIMESTAMPTZ NOT NULL,
  data          JSONB NOT NULL,
  field_changes JSONB NOT NULL DEFAULT '[]',
  PRIMARY KEY (repository_id, sha)
);

CREATE TABLE IF NOT EXISTS gitops_analyses (
  id            TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL REFERENCES gitops_repositories(id) ON DELETE CASCADE,
  owner_id      TEXT NOT NULL,
  incident_id   TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('done', 'failed')),
  result        JSONB NOT NULL DEFAULT '{}',
  error         TEXT,
  created_by    TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS gitops_analyses_owner ON gitops_analyses (owner_id, created_at DESC);

CREATE TABLE IF NOT EXISTS gitops_recommendations (
  id              TEXT PRIMARY KEY,
  analysis_id     TEXT NOT NULL UNIQUE REFERENCES gitops_analyses(id) ON DELETE CASCADE,
  repository_id   TEXT NOT NULL,
  owner_id        TEXT NOT NULL,
  incident_id     TEXT NOT NULL,
  data            JSONB NOT NULL,
  validation      JSONB NOT NULL DEFAULT '[]',
  decision        TEXT NOT NULL DEFAULT 'proposed' CHECK (decision IN ('proposed', 'accepted', 'rejected', 'changes_requested')),
  decided_by      TEXT,
  decided_at      TIMESTAMPTZ,
  decision_reason TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS gitops_remediations (
  id                TEXT PRIMARY KEY,
  recommendation_id TEXT NOT NULL REFERENCES gitops_recommendations(id) ON DELETE CASCADE,
  repository_id     TEXT NOT NULL,
  owner_id          TEXT NOT NULL,
  incident_id       TEXT NOT NULL,
  idempotency_key   TEXT NOT NULL UNIQUE,
  state             TEXT NOT NULL,
  version           INTEGER NOT NULL DEFAULT 1,
  data              JSONB NOT NULL,
  created_by        TEXT NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS gitops_remediations_state ON gitops_remediations (state);

CREATE TABLE IF NOT EXISTS gitops_approvals (
  id              BIGSERIAL PRIMARY KEY,
  remediation_id  TEXT NOT NULL REFERENCES gitops_remediations(id) ON DELETE CASCADE,
  decision        TEXT NOT NULL CHECK (decision IN ('approve', 'reject', 'request_changes')),
  actor_id        TEXT NOT NULL,
  actor_role      TEXT NOT NULL,
  approver_role   TEXT NOT NULL,
  reason          TEXT NOT NULL,
  args_digest     TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS gitops_events (
  id             BIGSERIAL PRIMARY KEY,
  owner_id       TEXT NOT NULL,
  repository_id  TEXT,
  remediation_id TEXT,
  type           TEXT NOT NULL,
  actor          TEXT NOT NULL,
  payload        JSONB NOT NULL DEFAULT '{}',
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS gitops_events_owner ON gitops_events (owner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS gitops_events_remediation ON gitops_events (remediation_id, id);
