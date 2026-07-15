import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  DATABASE_URL: z.string().min(1),
  HORIZON_URL: z.url().default('https://horizon-testnet.stellar.org'),
  SOROBAN_RPC_URL: z.url().default('https://soroban-testnet.stellar.org'),
  NETWORK_PASSPHRASE: z.string().default('Test SDF Network ; September 2015'),
  GUARDIAN_CONTRACT_ID: z.string().regex(/^C[A-Z2-7]{55}$/, 'must be a contract ID'),
  // Optional at load: only required when enforcement actually runs.
  ENFORCEMENT_SECRET_KEY: z
    .string()
    .regex(/^S[A-Z2-7]{55}$/)
    .optional()
    .or(z.literal('').transform(() => undefined)),
  PORT: z.coerce.number().int().positive().default(4000),
  ALERT_WEBHOOK_URL: z
    .url()
    .optional()
    .or(z.literal('').transform(() => undefined)),
  POLL_INTERVAL_MS: z.coerce.number().int().min(1000).default(5000),
  DASHBOARD_ORIGIN: z
    .url()
    .optional()
    .or(z.literal('').transform(() => undefined)),

  // SEP-10 reviewer authentication. Required, not optional: without these the
  // API cannot prove who is ordering a freeze, and the previous behaviour —
  // trusting a caller-supplied name — is not a fallback worth degrading to.
  // Failing at startup is the point.
  SEP10_SERVER_SECRET: z
    .string()
    .regex(/^S[A-Z2-7]{55}$/, 'must be a Stellar secret key'),
  /** The domain reviewers are authenticating to; embedded in the challenge. */
  SEP10_HOME_DOMAIN: z.string().min(1),
  /**
   * The domain serving this API. Defaults to the home domain, which is correct
   * only when the API and the challenge issuer share a host — set it explicitly
   * when they do not, or clients will reject the challenge.
   */
  SEP10_WEB_AUTH_DOMAIN: z
    .string()
    .min(1)
    .optional()
    .or(z.literal('').transform(() => undefined)),
  /** Signs session tokens. A leaked value lets an attacker mint any reviewer. */
  SESSION_SIGNING_SECRET: z
    .string()
    .min(16, 'must be at least 16 characters'),

  /**
   * Comma-separated issuer secret keys, for assets Guardian can actually halt.
   *
   * A freeze only binds when Guardian can sign as the asset's ISSUER and that
   * issuer has AUTH_REVOCABLE set — only then can it clear the AUTHORIZED flag
   * on a holder's trustline. Guardian will never hold a third party's issuing
   * key, so in practice this covers only assets Guardian itself issues;
   * everything else is advisory and reports as such.
   *
   * Empty is the correct default. An empty provider means every freeze is
   * honestly advisory, which beats implying reach we do not have.
   */
  ISSUER_SECRET_KEYS: z
    .string()
    .optional()
    .or(z.literal('').transform(() => undefined)),
});

export type Config = z.infer<typeof envSchema>;

/** Parse and validate configuration from the environment. Fails fast. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  ${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  return parsed.data;
}

/** Mainnet guard: Guardian must never run against the public network. */
export function assertNotMainnet(config: Config): void {
  if (config.NETWORK_PASSPHRASE.includes('Public Global Stellar Network')) {
    throw new Error(
      'Refusing to start: NETWORK_PASSPHRASE targets Mainnet. ' +
        'Guardian is Testnet-only until a Mainnet pilot is explicitly approved.',
    );
  }
}
