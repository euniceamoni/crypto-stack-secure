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
