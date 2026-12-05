-- Real GitOps remediation (reports/gitops-design.md §3). A fix to a GitOps-managed object is a pull request against
-- the connected repository: opened, checked by CI, approved by a human, merged, then confirmed synced by the
-- controller that owns the object. Each such fix is a remediation sub-aggregate (gitops_remediations) with an
-- append-only transition log (gitops_remediation_events). Connections never hold a secret: `auth` names an env var
-- or an encrypted GitHub App credential row. The existing git_pull_requests and live_remediations tables are untouched.

-- ---------------------------------------------------------------- connections

CREATE SEQUENCE IF NOT EXISTS gitops_connection_seq;

CREATE TABLE IF NOT EXISTS gitops_connections (
  id              TEXT PRIMARY KEY DEFAULT ('GRC-' || lpad(nextval('gitops_connection_seq')::text, 4, '0')),
  provider        TEXT NOT NULL CHECK (provider IN ('local', 'github')),
  repository_id   TEXT NOT NULL,              -- canonical id: equals ConfigRevision.repository and context.gitops.repository
  locator         TEXT NOT NULL,              -- local: bare repo abs path (under GITOPS_LOCAL_ROOT); github: owner/name
  target_branch   TEXT NOT NULL,
  managed_paths   TEXT[] NOT NULL CHECK (cardinality(managed_paths) > 0),
  controller      TEXT NOT NULL,              -- the controller expected to report sync (e.g. demo-mesh-sync)
  auth            JSONB NOT NULL DEFAULT '{"kind":"none"}'::jsonb,  -- {kind:none}|{kind:token_ref,ref:"env:X"}|{kind:github_app,...}; never a secret
  merge_mode      TEXT NOT NULL DEFAULT 'platform' CHECK (merge_mode IN ('platform', 'forge_human')),
  required_checks TEXT[] NOT NULL DEFAULT '{}',
  ci_timeout_s    INT NOT NULL DEFAULT 600 CHECK (ci_timeout_s BETWEEN 30 AND 7200),
  sync_timeout_s  INT NOT NULL DEFAULT 300 CHECK (sync_timeout_s BETWEEN 30 AND 86400),
  enabled         BOOLEAN NOT NULL DEFAULT false,
  validation      JSONB NOT NULL,
  validated_at    TIMESTAMPTZ,
  created_by      TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  version         INT NOT NULL DEFAULT 1
);
-- At most one enabled connection per repository: routing is never ambiguous.
CREATE UNIQUE INDEX IF NOT EXISTS gitops_connections_one_enabled ON gitops_connections (repository_id) WHERE enabled;

-- ---------------------------------------------------------------- remediations (the PR sub-aggregate)

CREATE SEQUENCE IF NOT EXISTS gitops_remediation_seq;

CREATE TABLE IF NOT EXISTS gitops_remediations (
  id              TEXT PRIMARY KEY DEFAULT ('GRM-' || lpad(nextval('gitops_remediation_seq')::text, 6, '0')),
  connection_id   TEXT NOT NULL REFERENCES gitops_connections(id),
  incident_id     TEXT NOT NULL REFERENCES incidents(id),
  run_id          TEXT NOT NULL,
  plan_id         TEXT NOT NULL,
  action_id       TEXT NOT NULL,
  repository_id   TEXT NOT NULL,
  target_branch   TEXT NOT NULL,
  controller      TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,        -- the scoped execution key (`${incident}:${key}`)
  dedupe_key      TEXT NOT NULL,               -- incident + action args digest: one active PR per exact change
  args_digest     TEXT NOT NULL,
  diff_digest     TEXT NOT NULL,               -- digest(path, changes, baseSha): what a merge approval binds to (with head_sha)
  strategy        TEXT NOT NULL CHECK (strategy IN ('commit_revert', 'field_forward_fix', 'compensating')),
  compensates     TEXT REFERENCES gitops_remediations(id),
  cause_commit    TEXT,
  base_sha        TEXT NOT NULL,
  path            TEXT NOT NULL,
  object_ref      TEXT NOT NULL,
  changes         JSONB NOT NULL,              -- [{field, from, to}]
  branch          TEXT NOT NULL,
  title           TEXT NOT NULL,
  body            TEXT NOT NULL,
  pr              JSONB,                       -- PullRequestRef
  state           TEXT NOT NULL,
  state_since     TIMESTAMPTZ NOT NULL DEFAULT now(),
  ci              JSONB NOT NULL DEFAULT '{"status":"pending","checks":[]}'::jsonb,
  approval        JSONB,                       -- {decision, by, role, actorKind, headSha, diffDigest, atMs, reason}
  merge           JSONB,                       -- {sha, atMs, by, byKind}
  sync            JSONB,                       -- {controller, revision, syncedAtMs, fields:[{field,value}], confirmedAtMs}
  deadlines       JSONB NOT NULL DEFAULT '{}'::jsonb, -- {approvalBy, ciBy, ciMissingBy, syncWarnAt, syncBy}
  attempts        JSONB NOT NULL DEFAULT '{}'::jsonb, -- {open, merge, close, compensate}
  next_check_at   TIMESTAMPTZ,                 -- NULL: waiting for a human only, or terminal
  lease_owner     TEXT,
  lease_until     TIMESTAMPTZ,
  last_error      TEXT,
  version         INT NOT NULL DEFAULT 1,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- One active remediation per exact change (terminal states release the dedupe key).
CREATE UNIQUE INDEX IF NOT EXISTS gitops_remediations_active ON gitops_remediations (dedupe_key)
  WHERE state NOT IN ('verified', 'verification_failed', 'rejected', 'ci_failed', 'conflict', 'merge_blocked', 'closed_externally',
                      'cancelled', 'open_failed', 'compensated', 'compensation_failed');
CREATE INDEX IF NOT EXISTS gitops_remediations_due ON gitops_remediations (next_check_at) WHERE next_check_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS gitops_remediations_incident ON gitops_remediations (incident_id, created_at);

-- Append-only transition log of the sub-aggregate (never updated or deleted by the application).
CREATE TABLE IF NOT EXISTS gitops_remediation_events (
  id             BIGSERIAL PRIMARY KEY,
  remediation_id TEXT NOT NULL REFERENCES gitops_remediations(id),
  incident_id    TEXT NOT NULL,
  seq            INT NOT NULL,
  from_state     TEXT,
  to_state       TEXT NOT NULL,
  trigger        TEXT NOT NULL,
  actor          TEXT NOT NULL,
  detail         TEXT NOT NULL,
  data           JSONB NOT NULL DEFAULT '{}'::jsonb,
  at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (remediation_id, seq)
);

-- ---------------------------------------------------------------- controller reports

CREATE TABLE IF NOT EXISTS gitops_controller_status (
  controller           TEXT NOT NULL,
  repository_id        TEXT NOT NULL,
  branch               TEXT NOT NULL,
  revision             TEXT,
  synced_at            TIMESTAMPTZ,
  reported_at          TIMESTAMPTZ NOT NULL,
  kind                 TEXT NOT NULL,
  self_heal            BOOLEAN NOT NULL,
  reconcile_interval_s INT NOT NULL,
  sync_window          JSONB,
  health               TEXT NOT NULL,
  drift                JSONB NOT NULL DEFAULT '[]'::jsonb,
  PRIMARY KEY (controller, repository_id, branch)
);

CREATE TABLE IF NOT EXISTS gitops_sync_reports (
  id                BIGSERIAL PRIMARY KEY,
  report_id         TEXT NOT NULL,
  controller        TEXT NOT NULL,
  repository_id     TEXT NOT NULL,
  branch            TEXT NOT NULL,
  revision          TEXT NOT NULL,
  synced_at         TIMESTAMPTZ NOT NULL,
  trigger           TEXT NOT NULL,
  changed           JSONB NOT NULL,
  objects           JSONB NOT NULL,
  self_heal_reverts JSONB NOT NULL DEFAULT '[]'::jsonb,
  received_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (controller, report_id)
);
CREATE INDEX IF NOT EXISTS gitops_sync_reports_lookup ON gitops_sync_reports (controller, repository_id, branch, synced_at);

-- ---------------------------------------------------------------- local forge (PR records for the local bare-repo provider)

CREATE TABLE IF NOT EXISTS local_forge_pull_requests (
  repo_locator    TEXT NOT NULL,
  number          INT NOT NULL,
  branch          TEXT NOT NULL,
  base            TEXT NOT NULL,
  base_sha        TEXT NOT NULL,
  head_sha        TEXT NOT NULL,
  title           TEXT NOT NULL,
  body            TEXT NOT NULL,
  state           TEXT NOT NULL CHECK (state IN ('open', 'merged', 'closed')),
  merge_sha       TEXT,
  merged_by       TEXT,
  merged_at       TIMESTAMPTZ,
  closed_by       TEXT,
  checks          JSONB NOT NULL DEFAULT '[]'::jsonb,
  comments        JSONB NOT NULL DEFAULT '[]'::jsonb,
  idempotency_key TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (repo_locator, number),
  UNIQUE (repo_locator, branch)
);

-- ---------------------------------------------------------------- GitHub App credentials (encrypted) and flow states

CREATE TABLE IF NOT EXISTS github_app_credentials (
  id                 TEXT PRIMARY KEY,
  app_id             BIGINT NOT NULL,
  slug               TEXT NOT NULL,
  private_key_enc    BYTEA NOT NULL,          -- AES-256-GCM with OPS_SECRET_KEY; never stored or returned in clear
  webhook_secret_enc BYTEA,
  created_by         TEXT NOT NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS gitops_flow_states (
  state      TEXT PRIMARY KEY,
  purpose    TEXT NOT NULL,
  actor      TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at    TIMESTAMPTZ
);
