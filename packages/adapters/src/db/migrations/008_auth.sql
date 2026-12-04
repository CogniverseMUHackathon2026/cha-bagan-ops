-- Console sign-in: people, their sessions, and which in-app notifications each person has read.
--  - app_users: one row per person who can sign in. role is the console role (engineer | admin); only an admin may
--    approve or reject a remediation action or make the platform less safe. password_hash is scrypt (never the password).
--  - app_sessions: an opaque random token lives in the browser's httpOnly cookie; only its SHA-256 is stored here,
--    so a leaked table does not hand out live sessions. A session ends at expires_at or on sign-out.
--  - notification_reads: per-person read marks for the notifications the worker relays (UNIQUE per person and row).
CREATE TABLE IF NOT EXISTS app_users (
  id            TEXT PRIMARY KEY,
  display_name  TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('engineer', 'admin')),
  password_hash TEXT NOT NULL,
  disabled      BOOLEAN NOT NULL DEFAULT false,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS app_sessions (
  token_hash    TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at    TIMESTAMPTZ NOT NULL,
  last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS app_sessions_user ON app_sessions (user_id);
CREATE INDEX IF NOT EXISTS app_sessions_expiry ON app_sessions (expires_at);

CREATE TABLE IF NOT EXISTS notification_reads (
  user_id         TEXT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  notification_id BIGINT NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
  read_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, notification_id)
);
