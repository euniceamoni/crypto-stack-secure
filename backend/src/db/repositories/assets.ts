import type pg from 'pg';
import type { EnforcementScope, ProtectedAsset } from '../../types.js';

/** Reserved issuer for native XLM, which has no issuing account. */
export const NATIVE_ISSUER = 'native';

/**
 * How long a chain-verified scope stays trustworthy. A capability confirmed
 * months ago proves nothing now: the issuer may have cleared AUTH_REVOCABLE or
 * dropped Guardian's signer. Callers may override per query.
 */
export const DEFAULT_MAX_VERIFICATION_AGE_SECONDS = 24 * 3600;

/** A stored capability claim: the asset plus the provenance of its scope. */
export interface StoredProtectedAsset extends ProtectedAsset {
  /** When the scope was last confirmed on-chain; null = never verified. */
  verifiedAt: Date | null;
  updatedAt: Date;
}

interface AssetRow {
  code: string;
  issuer: string;
  scope: EnforcementScope;
  verified_at: Date | null;
  updated_at: Date;
}

function toAsset(row: AssetRow): StoredProtectedAsset {
  return {
    code: row.code,
    issuer: row.issuer,
    scope: row.scope,
    verifiedAt: row.verified_at,
    updatedAt: row.updated_at,
  };
}

/**
 * SQL for the scope a caller may actually rely on. A claim counts as binding
 * only if it says so AND was verified inside the freshness window; unknown,
 * unverified, and stale all collapse to 'advisory'. Expressed once, in SQL, so
 * every read path degrades the same way.
 */
const EFFECTIVE_SCOPE = `
  CASE
    WHEN pa.scope = 'binding'
     AND pa.verified_at IS NOT NULL
     AND pa.verified_at > now() - make_interval(secs => $%AGE%::double precision)
    THEN 'binding'
    ELSE 'advisory'
  END`;

export class AssetsRepo {
  constructor(private readonly pool: pg.Pool) {}

  /**
   * Record an asset's enforcement capability as observed on-chain.
   * `verifiedAt` is required, not defaulted: a scope with no verification time
   * is an unproven claim and will never resolve as binding.
   */
  async upsert(asset: ProtectedAsset, verifiedAt: Date | null): Promise<StoredProtectedAsset> {
    const { rows } = await this.pool.query<AssetRow>(
      `INSERT INTO protected_assets (code, issuer, scope, verified_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (code, issuer) DO UPDATE
         SET scope = EXCLUDED.scope,
             verified_at = EXCLUDED.verified_at,
             updated_at = now()
       RETURNING code, issuer, scope, verified_at, updated_at`,
      [asset.code, asset.issuer, asset.scope, verifiedAt],
    );
    // INSERT ... RETURNING always yields a row; a constraint violation throws.
    return toAsset(rows[0] as AssetRow);
  }

  async get(code: string, issuer: string): Promise<StoredProtectedAsset | null> {
    const { rows } = await this.pool.query<AssetRow>(
      `SELECT code, issuer, scope, verified_at, updated_at
         FROM protected_assets
        WHERE code = $1 AND issuer = $2`,
      [code, issuer],
    );
    return rows[0] ? toAsset(rows[0]) : null;
  }

  async list(): Promise<StoredProtectedAsset[]> {
    const { rows } = await this.pool.query<AssetRow>(
      `SELECT code, issuer, scope, verified_at, updated_at
         FROM protected_assets
        ORDER BY verified_at DESC NULLS LAST, code`,
    );
    return rows.map(toAsset);
  }

  /**
   * The scope a freeze may rely on right now. Returns 'advisory' for an asset
   * that is unknown, never verified, or verified too long ago — never throws
   * and never optimistic, because the caller uses this to decide whether it is
   * telling a user their funds are actually halted.
   */
  async resolveScope(
    code: string,
    issuer: string,
    maxAgeSeconds: number = DEFAULT_MAX_VERIFICATION_AGE_SECONDS,
  ): Promise<EnforcementScope> {
    const { rows } = await this.pool.query<{ scope: EnforcementScope }>(
      `SELECT ${EFFECTIVE_SCOPE.replace('$%AGE%', '$3')} AS scope
         FROM protected_assets pa
        WHERE pa.code = $1 AND pa.issuer = $2`,
      [code, issuer, maxAgeSeconds],
    );
    return rows[0]?.scope ?? 'advisory';
  }

  /**
   * Every asset the account has transacted in, with the scope Guardian can
   * currently rely on for each. Assets with no capability record are reported
   * as advisory rather than dropped: an asset Guardian has never assessed is
   * one it cannot halt, and omitting it would understate a freeze's gaps.
   */
  async listForAccount(
    address: string,
    maxAgeSeconds: number = DEFAULT_MAX_VERIFICATION_AGE_SECONDS,
  ): Promise<ProtectedAsset[]> {
    const { rows } = await this.pool.query<{ code: string; issuer: string; scope: EnforcementScope }>(
      `SELECT DISTINCT
              COALESCE(pa.code, split_part(t.asset, ':', 1)) AS code,
              COALESCE(pa.issuer, split_part(t.asset, ':', 2)) AS issuer,
              COALESCE(${EFFECTIVE_SCOPE.replace('$%AGE%', '$2')}, 'advisory') AS scope
         FROM transactions t
         LEFT JOIN protected_assets pa ON pa.asset_key = t.asset
        WHERE t.account = $1`,
      [address, maxAgeSeconds],
    );
    return rows.map((row) => ({
      // 'native' has no ':' to split, so an unrecorded native row yields
      // code 'native' / issuer ''. Normalize to the canonical sentinel form.
      code: row.issuer === '' ? 'XLM' : row.code,
      issuer: row.issuer === '' ? NATIVE_ISSUER : row.issuer,
      scope: row.scope,
    }));
  }
}
