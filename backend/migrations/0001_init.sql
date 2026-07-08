-- Guardian core schema: monitored accounts, observed transactions,
-- counterparty adjacency, mirrored policy state, flags, and audit log.

CREATE TABLE accounts (
  address            TEXT PRIMARY KEY,
  label              TEXT,
  monitoring_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  -- Phase 6: per-account automation level. 'manual' = human approves every
  -- enforcement; 'notify' = auto-enforce but always notify; both keep the
  -- audit trail. Default is the safest.
  automation_level   TEXT NOT NULL DEFAULT 'manual'
                     CHECK (automation_level IN ('manual', 'notify')),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE transactions (
  id           BIGSERIAL PRIMARY KEY,
  tx_hash      TEXT NOT NULL,
  op_id        TEXT NOT NULL,
  account      TEXT NOT NULL REFERENCES accounts(address) ON DELETE CASCADE,
  counterparty TEXT NOT NULL,
  direction    TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  asset        TEXT NOT NULL,
  amount       NUMERIC(30, 7) NOT NULL CHECK (amount > 0),
  memo         TEXT,
  ledger       INTEGER NOT NULL,
  occurred_at  TIMESTAMPTZ NOT NULL,
  ingested_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (op_id, account)
);

CREATE INDEX idx_tx_account_time ON transactions (account, occurred_at DESC);
CREATE INDEX idx_tx_counterparty ON transactions (counterparty);

-- Adjacency table: one row per (account, counterparty) edge, for
-- new-counterparty detection and network queries without scanning history.
CREATE TABLE counterparties (
  account      TEXT NOT NULL REFERENCES accounts(address) ON DELETE CASCADE,
  counterparty TEXT NOT NULL,
  first_seen   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen    TIMESTAMPTZ NOT NULL DEFAULT now(),
  tx_count     INTEGER NOT NULL DEFAULT 0,
  total_amount NUMERIC(30, 7) NOT NULL DEFAULT 0,
  PRIMARY KEY (account, counterparty)
);

-- Mirror of on-chain policy + status, refreshed by the listener; the chain
-- is authoritative, this is a queryable cache.
CREATE TABLE policy_state (
  account                TEXT PRIMARY KEY REFERENCES accounts(address) ON DELETE CASCADE,
  max_tx_amount          NUMERIC(30, 7),
  allowlist_mode         BOOLEAN NOT NULL DEFAULT FALSE,
  allowed_counterparties JSONB NOT NULL DEFAULT '[]',
  approvers              JSONB NOT NULL DEFAULT '[]',
  unfreeze_threshold     INTEGER,
  status                 TEXT NOT NULL DEFAULT 'active'
                         CHECK (status IN ('active', 'flagged', 'frozen')),
  synced_at              TIMESTAMPTZ
);

-- Pending/resolved risk flags: the manual review queue.
CREATE TABLE flags (
  id              BIGSERIAL PRIMARY KEY,
  account         TEXT NOT NULL REFERENCES accounts(address) ON DELETE CASCADE,
  tx_hash         TEXT,
  score           NUMERIC(6, 2) NOT NULL,
  tier            TEXT NOT NULL CHECK (tier IN ('low', 'medium', 'high')),
  reasons         JSONB NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'approved', 'dismissed')),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at     TIMESTAMPTZ,
  resolved_by     TEXT,
  resolution_note TEXT
);

CREATE INDEX idx_flags_status ON flags (status, created_at DESC);
CREATE INDEX idx_flags_account ON flags (account, created_at DESC);

CREATE TABLE denylist (
  address  TEXT PRIMARY KEY,
  reason   TEXT NOT NULL,
  added_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Every consequential action, on-chain or off-chain, human or automated.
CREATE TABLE audit_log (
  id         BIGSERIAL PRIMARY KEY,
  actor      TEXT NOT NULL,
  action     TEXT NOT NULL,
  subject    TEXT NOT NULL,
  details    JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_audit_subject ON audit_log (subject, created_at DESC);

-- Resumption cursors for the Horizon / Soroban RPC listeners.
CREATE TABLE listener_cursor (
  id         TEXT PRIMARY KEY,
  cursor     TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
