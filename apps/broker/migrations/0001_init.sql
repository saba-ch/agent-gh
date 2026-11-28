-- agent-gh broker schema, version 1.
--
-- Conventions:
-- * Times are Unix seconds (INTEGER).
-- * Secrets that let someone act (session tokens, device codes, web session ids)
--   are stored only as SHA-256 hex, so a dump of this database can't be replayed.
-- * GitHub tokens are never stored.
-- * `role` columns allow exactly the roles in packages/shared/src/roles.ts; a
--   test keeps the two lists in sync.
-- * sessions, device_codes and audit hold no foreign keys to installations or
--   repos: those rows can be deleted by webhooks while sessions are kept as
--   revoked history and audit rows outlive everything.

-- A GitHub App installation on a user or organization account.
CREATE TABLE installations (
  id            INTEGER PRIMARY KEY,               -- GitHub installation id
  account_login TEXT    NOT NULL,
  account_type  TEXT    NOT NULL CHECK (account_type IN ('User', 'Organization')),
  status        TEXT    NOT NULL DEFAULT 'active'
                CHECK (status IN ('active', 'suspended', 'deleted')),
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);

-- Repos an installation has been granted. A repo belongs to one installation
-- of the App at a time.
CREATE TABLE repos (
  repo_id         INTEGER PRIMARY KEY,             -- GitHub repository id
  installation_id INTEGER NOT NULL REFERENCES installations (id) ON DELETE CASCADE,
  full_name       TEXT    NOT NULL COLLATE NOCASE, -- owner/name, as GitHub reports it
  created_at      INTEGER NOT NULL
);
CREATE UNIQUE INDEX repos_full_name ON repos (full_name);
CREATE INDEX repos_installation ON repos (installation_id);

-- A broker session: what the CLI holds after a human approves a device login.
-- Exchanged for 1-hour GitHub tokens on each /token call.
CREATE TABLE sessions (
  id              TEXT    PRIMARY KEY,             -- random, not secret; used in audit
  token_hash      TEXT    NOT NULL UNIQUE,         -- SHA-256 of the agh_ bearer token
  installation_id INTEGER NOT NULL,
  repo_id         INTEGER NOT NULL,
  repo_full_name  TEXT    NOT NULL,
  role            TEXT    NOT NULL CHECK (role IN ('read', 'contributor', 'maintainer')),
  approver_login  TEXT    NOT NULL,
  machine         TEXT,
  created_at      INTEGER NOT NULL,
  expires_at      INTEGER NOT NULL,
  revoked_at      INTEGER,
  revoke_reason   TEXT,
  CHECK (expires_at > created_at)
);
CREATE INDEX sessions_installation ON sessions (installation_id);
CREATE INDEX sessions_repo ON sessions (repo_id);

-- An RFC 8628 device authorization request. Lives 10 minutes, used once.
CREATE TABLE device_codes (
  device_code_hash TEXT    PRIMARY KEY,            -- SHA-256 of the device_code
  user_code        TEXT    NOT NULL UNIQUE,        -- XXXX-XXXX the human types
  installation_id  INTEGER NOT NULL,
  repo_id          INTEGER NOT NULL,
  repo_full_name   TEXT    NOT NULL,
  role             TEXT    NOT NULL CHECK (role IN ('read', 'contributor', 'maintainer')),
  machine          TEXT,
  ip               TEXT,
  country          TEXT,
  status           TEXT    NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending', 'approved', 'denied', 'consumed')),
  approver_login   TEXT,
  session_id       TEXT    REFERENCES sessions (id),
  interval_s       INTEGER NOT NULL DEFAULT 5,     -- current poll interval (slow_down raises it)
  last_polled_at   INTEGER,
  created_at       INTEGER NOT NULL,
  expires_at       INTEGER NOT NULL,
  CHECK (expires_at > created_at)
);
CREATE INDEX device_codes_expires ON device_codes (expires_at);

-- The approver's browser session on the approval page. Created before GitHub
-- sign-in (to hold the OAuth state), filled in after it.
CREATE TABLE web_sessions (
  id_hash        TEXT    PRIMARY KEY,              -- SHA-256 of the cookie value
  csrf_token     TEXT    NOT NULL,
  oauth_state    TEXT,
  github_login   TEXT,
  github_user_id INTEGER,
  created_at     INTEGER NOT NULL,
  expires_at     INTEGER NOT NULL,
  CHECK (expires_at > created_at)
);
CREATE INDEX web_sessions_expires ON web_sessions (expires_at);

-- GitHub webhook deliveries already processed, keyed by X-GitHub-Delivery.
CREATE TABLE webhook_deliveries (
  delivery_id TEXT    PRIMARY KEY,
  event       TEXT    NOT NULL,
  action      TEXT,
  received_at INTEGER NOT NULL
);
CREATE INDEX webhook_deliveries_received ON webhook_deliveries (received_at);

-- Append-only record of logins, approvals, denials, mints and revokes.
CREATE TABLE audit (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  ts         INTEGER NOT NULL,
  event      TEXT    NOT NULL,                     -- e.g. login.approved, token.minted
  session_id TEXT,
  repo       TEXT,                                 -- owner/name at the time of the event
  role       TEXT,
  actor      TEXT,                                 -- GitHub login, or "agent", or "github"
  detail     TEXT    CHECK (detail IS NULL OR json_valid(detail))
);
CREATE INDEX audit_session ON audit (session_id);
CREATE INDEX audit_repo_ts ON audit (repo, ts);
