-- Guardian enforcement capability: which assets a freeze can actually bind,
-- and which addresses are permitted to order one.
--
-- Both tables exist to close the same gap: Guardian previously *claimed*
-- authority it had not established. An asset was frozen without checking the
-- freeze could be enforced, and a flag was resolved by whoever typed a name
-- into the `reviewer` field.

-- Assets Guardian may be able to enforce against.
--
-- A freeze only genuinely halts an asset when Guardian can revoke the holder's
-- trustline authorization, which requires the issuer to be Guardian-signable
-- AND to have AUTH_REVOCABLE set. Anything else is advisory: the contract
-- records the freeze, but the tokens still move. That capability is a property
-- of the chain, not of this table, so every row here is a cached observation
-- with an explicit expiry story (see verified_at).
CREATE TABLE protected_assets (
  code        TEXT NOT NULL CHECK (code <> ''),
  -- Native XLM has no issuer. It is stored with the reserved sentinel issuer
  -- 'native' rather than NULL, because NULL cannot participate in a primary
  -- key and a nullable issuer would silently split 'XLM'/NULL from 'XLM'/''.
  -- The sentinel is safe to reserve: it is not a valid Stellar G... address.
  issuer      TEXT NOT NULL CHECK (issuer = 'native' OR issuer ~ '^G[A-Z2-7]{55}$'),

  -- Default is 'advisory', never 'binding'. An asset must not become
  -- enforceable-looking merely because a row was created and nobody filled
  -- this in. Enforcement power is opt-in and must be proven.
  scope       TEXT NOT NULL DEFAULT 'advisory'
              CHECK (scope IN ('binding', 'advisory')),

  -- When this scope was last confirmed against the chain. NULL = never
  -- checked. Deliberately nullable with no default: a row inserted without a
  -- verification time is an unverified claim, and readers downgrade it to
  -- advisory. A timestamp defaulting to now() would let an unverified row
  -- masquerade as freshly confirmed, which is exactly the failure this
  -- column exists to prevent.
  verified_at TIMESTAMPTZ,

  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- Native XLM can never be revoked by anyone: there is no issuer to sign the
  -- revocation. Enforced in the schema so no code path, present or future,
  -- can record it as binding.
  CONSTRAINT native_is_never_binding
    CHECK (issuer <> 'native' OR scope = 'advisory'),

  PRIMARY KEY (code, issuer)
);

-- The canonical wire form of an asset, matching transactions.asset as the
-- listener writes it ('native', or 'CODE:ISSUER'). Generated rather than
-- written by callers so the two representations cannot drift apart, and so
-- joins against transaction history need no string assembly at the call site.
ALTER TABLE protected_assets
  ADD COLUMN asset_key TEXT
  GENERATED ALWAYS AS (
    CASE WHEN issuer = 'native' THEN 'native' ELSE code || ':' || issuer END
  ) STORED;

CREATE UNIQUE INDEX idx_protected_assets_key ON protected_assets (asset_key);

-- The reviewer allowlist: addresses permitted to approve or dismiss flags,
-- and therefore to trigger a freeze. Agent C's SEP-10 middleware proves an
-- address; this table decides whether that proven address may act.
CREATE TABLE reviewers (
  -- A Stellar public key (Ed25519, StrKey 'G...'), not a free-text name.
  -- Authority must be tied to something a holder can prove control of.
  address    TEXT PRIMARY KEY CHECK (address ~ '^G[A-Z2-7]{55}$'),
  label      TEXT,
  added_at   TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- Revocation is a soft delete: NULL = active, set = revoked.
  --
  -- Hard deletion is NOT acceptable here. flags.resolved_by and
  -- audit_log.actor store reviewer addresses as plain text with no foreign
  -- key, so deleting a compromised reviewer would leave their past approvals
  -- attributed to an address this system can no longer explain. The first
  -- question asked after a compromise is "what did they approve, and were
  -- they authorized when they did it?" — a DELETE destroys the only record
  -- that answers it. Revoking removes authority going forward while keeping
  -- the audit trail intact.
  revoked_at TIMESTAMPTZ
);

-- The authorization check runs on every review action; keep it off a seq scan
-- as the allowlist accumulates revoked entries.
CREATE INDEX idx_reviewers_active ON reviewers (address) WHERE revoked_at IS NULL;
