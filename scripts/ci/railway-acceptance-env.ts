/**
 * Environment handed to the migration and verification children spawned by
 * the Railway acceptance runner. The children get an isolated, minimal
 * environment on purpose; this module lists exactly what crosses the boundary.
 */

export interface MigrationChildEnv extends Record<string, string> {
  NODE_ENV: "test";
  LOG_LEVEL: "warn";
  DATABASE_URL: string;
}

/**
 * Build the child environment for `scripts/db/migrate.ts`.
 *
 * `AIS_TRIGGER_POLICY_FILE` is forwarded when the operator configured it: the
 * migrator refuses to run (`TRIGGER_EXECUTION_POLICY_REQUIRED`) when the schema
 * contains triggers and no explicit execution-context policy is available, so
 * dropping the variable here would make acceptance impossible on any
 * environment that carries the financial triggers.
 */
export function migrationChildEnv(
  databaseUrl: string,
  source: Record<string, string | undefined> = process.env
): MigrationChildEnv {
  const env: MigrationChildEnv = {
    NODE_ENV: "test",
    LOG_LEVEL: "warn",
    DATABASE_URL: databaseUrl,
  };
  const policy = source.AIS_TRIGGER_POLICY_FILE?.trim();
  if (policy) env.AIS_TRIGGER_POLICY_FILE = policy;
  return env;
}
