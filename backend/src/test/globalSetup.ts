import pg from 'pg';

const TEST_DB_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://guardian@localhost:5433/guardian_test';

/**
 * Ensure the test database exists before any DB-backed suite runs. Each
 * suite migrates its own schema, but the database itself must exist first —
 * on a fresh Postgres (e.g. CI) no single suite can be relied on to create it.
 */
export async function setup(): Promise<void> {
  const dbName = TEST_DB_URL.split('/').pop();
  const adminUrl = TEST_DB_URL.replace(/\/[^/]+$/, '/postgres');
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    const { rowCount } = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [
      dbName,
    ]);
    if (!rowCount) await admin.query(`CREATE DATABASE ${dbName}`);
  } finally {
    await admin.end();
  }
}
