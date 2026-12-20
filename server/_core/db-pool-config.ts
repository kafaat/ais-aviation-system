/** Finite per-process admission budgets for the mysql2 connection pool. */
type PoolEnvironment = Record<string, string | undefined>;

function integerSetting(
  env: PoolEnvironment,
  name: string,
  fallback: number,
  min: number,
  max: number
) {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (
    !/^\d+$/.test(raw) ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  ) {
    // Never echo raw environment values into logs or startup errors.
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

export function readPoolConfig(env: PoolEnvironment = process.env) {
  const connectionLimit = integerSetting(env, "DB_POOL_SIZE", 20, 1, 1000);
  return {
    connectionLimit,
    maxIdle: integerSetting(
      env,
      "DB_MAX_IDLE",
      Math.min(10, connectionLimit),
      0,
      connectionLimit
    ),
    idleTimeout: integerSetting(env, "DB_IDLE_TIMEOUT", 60000, 1, 2147483647),
    // mysql2 interprets zero as unlimited: always keep this admission queue finite.
    queueLimit: integerSetting(env, "DB_QUEUE_LIMIT", 100, 1, 10000),
    waitForConnections: true,
    enableKeepAlive: true,
    keepAliveInitialDelay: 10000,
    connectTimeout: integerSetting(
      env,
      "DB_CONNECT_TIMEOUT",
      10000,
      1,
      2147483647
    ),
    multipleStatements: false,
    namedPlaceholders: true,
    timezone: "Z",
    dateStrings: false,
  } as const;
}
