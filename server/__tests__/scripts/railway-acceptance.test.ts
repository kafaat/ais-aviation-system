import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Drives `scripts/ci/railway-acceptance.ts` end to end with dependency doubles:
 * MySQL (`mysql2/promise`), Redis (`ioredis`), the child processes, the report
 * file, the web wait and the login journey. Nothing reaches a network or a
 * deployment. The script runs `main()` when imported, exactly as Railway runs
 * it, so each case imports a fresh copy and reads the `process.exitCode` and
 * the `RAILWAY_ACCEPTANCE_SUMMARY` line it leaves behind. Time is faked so the
 * readiness wait and the log-flush pause cost nothing.
 */

type ChildKind = "migrate" | "verify" | "suite";

interface DriverError extends Error {
  code?: string;
  errno?: number;
  sqlState?: string;
  fatal?: boolean;
}

interface FakeMysqlConnection {
  dead: (() => DriverError) | null;
  closed: boolean;
  stuck: boolean;
  socketClosed: boolean;
  queries: string[];
  emit(event: string, ...args: unknown[]): boolean;
  listenerCount(event: string): number;
}

interface FakeRedisClient {
  status: string;
}

interface LoginReport {
  passed: boolean;
  registerStatus: number | null;
  loginStatus: number | null;
  sessionIssued: boolean;
  sessionAccepted: boolean;
  logoutStatus: number | null;
  cleanup: string;
  latencyMs: number;
  error: string | null;
}

const world = vi.hoisted(() => ({
  mysql: {
    connectAttempts: [] as number[],
    connectFailure: null as null | ((attempt: number) => Error | null),
    connections: [] as FakeMysqlConnection[],
    queries: [] as string[],
    failQuery: null as null | ((sql: string) => Error | null),
    // A server that accepts the connection but never answers this statement.
    stallQuery: null as null | ((sql: string) => boolean),
    // A server whose handshake never completes.
    stallConnect: false,
    stalledEnds: [] as number[],
    unboundedStalls: 0,
    // end() calls that can never settle (a timed-out query is still active).
    hangingEnds: 0,
    // Queries sent on a connection that still holds a timed-out statement.
    queuedBehindStall: 0,
  },
  redis: {
    instances: [] as FakeRedisClient[],
    connectError: null as Error | null,
    flushes: [] as string[],
    flushError: null as null | ((flush: number) => Error | null),
  },
  children: { migrate: 0, verify: 0, suite: 0 } as Record<ChildKind, number>,
  onChild: null as null | ((kind: ChildKind) => void),
  spawned: [] as Array<{
    kind: ChildKind;
    args: string[];
    env: Record<string, string>;
  }>,
  report: null as Record<string, unknown> | null,
  reportText: null as string | null,
  login: null as null | LoginReport,
}));

vi.mock("mysql2/promise", async () => {
  const { EventEmitter } = await import("node:events");
  const closedState = () =>
    Object.assign(
      new Error("Can't add new command when connection is in closed state"),
      { fatal: true }
    );
  class FakeConnection extends EventEmitter {
    dead: (() => DriverError) | null = null;
    closed = false;
    // As in mysql2 3.x: a query timeout leaves the query as the active
    // command and does not mark the connection fatal, so end() never settles;
    // destroy() only half-closes the socket, which stays open until the
    // socket itself is destroyed.
    stuck = false;
    socketClosed = false;
    queries: string[] = [];
    connection = {
      stream: {
        destroy: () => {
          this.socketClosed = true;
        },
      },
    };
    constructor() {
      super();
      // mysql2/promise's createConnection leaves its own once('error') handler
      // attached after the handshake, so the first connection-level error is
      // swallowed when the caller registered none. Mirror that.
      this.once("error", () => undefined);
    }
    async query(input: string | { sql: string; timeout?: number }) {
      const sql = typeof input === "string" ? input : input.sql;
      const timeout = typeof input === "string" ? undefined : input.timeout;
      world.mysql.queries.push(sql);
      this.queries.push(sql);
      if (this.closed) throw closedState();
      if (this.dead) throw this.dead();
      // As in mysql2: a query sent while a timed-out one is still the active
      // command is queued behind it and never starts, so its own timeout
      // never starts either.
      if (this.stuck) {
        world.mysql.queuedBehindStall += 1;
        return new Promise(() => undefined);
      }
      if (world.mysql.stallQuery?.(sql)) {
        if (timeout === undefined) {
          world.mysql.unboundedStalls += 1;
          return new Promise(() => undefined);
        }
        // mysql2's query timeout: "Query inactivity timeout".
        await new Promise(resolve => setTimeout(resolve, timeout));
        world.mysql.stalledEnds.push(Date.now());
        this.stuck = true;
        throw Object.assign(new Error("Query inactivity timeout"), {
          code: "PROTOCOL_SEQUENCE_TIMEOUT",
        });
      }
      const injected = world.mysql.failQuery?.(sql);
      if (injected) throw injected;
      if (/^SELECT VERSION/.test(sql)) return [[{ version: "9.7.4" }], []];
      if (/^SELECT 1/.test(sql)) return [[{ ready: 1 }], []];
      if (/^DELETE FROM/.test(sql)) return [{ affectedRows: 1 }, []];
      return [{ affectedRows: 0 }, []];
    }
    async end() {
      if (this.stuck) {
        world.mysql.hangingEnds += 1;
        return new Promise<void>(() => undefined);
      }
      this.closed = true;
    }
    destroy() {
      this.closed = true;
    }
  }
  return {
    createConnection: async (options: { connectTimeout?: number }) => {
      world.mysql.connectAttempts.push(Date.now());
      if (world.mysql.stallConnect) {
        if (options.connectTimeout === undefined) {
          world.mysql.unboundedStalls += 1;
          return new Promise(() => undefined);
        }
        await new Promise(resolve =>
          setTimeout(resolve, options.connectTimeout)
        );
        world.mysql.stalledEnds.push(Date.now());
        throw Object.assign(new Error("connect ETIMEDOUT"), {
          code: "ETIMEDOUT",
          fatal: true,
        });
      }
      const failure = world.mysql.connectFailure?.(
        world.mysql.connectAttempts.length
      );
      if (failure) throw failure;
      const connection = new FakeConnection();
      world.mysql.connections.push(connection);
      return connection;
    },
  };
});

vi.mock("ioredis", async () => {
  const { EventEmitter } = await import("node:events");
  class FakeRedis extends EventEmitter {
    status = "wait";
    constructor() {
      super();
      world.redis.instances.push(this);
    }
    async connect() {
      if (world.redis.connectError) {
        this.status = "reconnecting";
        throw world.redis.connectError;
      }
      this.status = "ready";
    }
    async ping() {
      return "PONG";
    }
    async info() {
      return "# Server\r\nredis_version:8.2.13\r\n";
    }
    async flushdb() {
      world.redis.flushes.push(this.status);
      const failure = world.redis.flushError?.(world.redis.flushes.length);
      if (failure) throw failure;
      return "OK";
    }
    async quit() {
      this.status = "end";
      return "OK";
    }
    disconnect() {
      this.status = "end";
    }
  }
  return { default: FakeRedis };
});

vi.mock("node:child_process", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    spawn: (
      _command: string,
      args: string[],
      options: { env: Record<string, string> }
    ) => {
      const kind: ChildKind = args.includes(
        "scripts/verify-transaction-boundaries.ts"
      )
        ? "suite"
        : args.includes("verify")
          ? "verify"
          : "migrate";
      world.spawned.push({ kind, args, env: options.env });
      const child = new EventEmitter();
      setImmediate(() => {
        world.onChild?.(kind);
        child.emit("exit", world.children[kind], null);
      });
      return child;
    },
  };
});

vi.mock("node:fs/promises", async importOriginal => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
  mkdtemp: async (prefix: string) => `${prefix}fixture`,
  readFile: async () => {
    if (world.reportText !== null) return world.reportText;
    if (!world.report)
      throw Object.assign(new Error("ENOENT: no such file"), {
        code: "ENOENT",
      });
    return JSON.stringify(world.report);
  },
}));

vi.mock("../../../scripts/ci/railway-web-wait", () => ({
  LIVENESS_PATH: "/api/rest/health/live",
  waitForWeb: async () => ({
    reachable: true,
    attempts: 1,
    waitedMs: 0,
    lastStatus: 200,
    lastError: null,
  }),
}));

vi.mock("../../../scripts/ci/railway-login-journey", () => ({
  runLoginJourney: async (
    _baseUrl: URL,
    cleanup: (account: { email: string; userId: number }) => Promise<string>
  ) => {
    if (world.login) return world.login;
    // As the real journey does (railway-login-journey.ts): a cleanup failure
    // is recorded and fails the journey; it is not thrown.
    let removed: string;
    try {
      removed = await cleanup({
        email: "acceptance-synthetic@example.com",
        userId: 4242,
      });
    } catch (error) {
      return {
        passed: false,
        registerStatus: 200,
        loginStatus: 200,
        sessionIssued: true,
        sessionAccepted: true,
        logoutStatus: 200,
        cleanup: `failed: ${(error as Error).message}`,
        latencyMs: 12,
        error: null,
      };
    }
    return {
      passed: true,
      registerStatus: 200,
      loginStatus: 200,
      sessionIssued: true,
      sessionAccepted: true,
      logoutStatus: 200,
      cleanup: removed,
      latencyMs: 12,
      error: null,
    };
  },
}));

const MYSQL_PASSWORD = "mysql-admin-Zq81vT";
const REDIS_PASSWORD = "redis-default-Kx52pW";
const ADMIN_URL = `mysql://root:${MYSQL_PASSWORD}@mysql.railway.internal:3306/railway`;
const REDIS_URL = `redis://default:${REDIS_PASSWORD}@redis.railway.internal:6379`;
const WEB_URL = "http://ais-web.railway.internal:3000";
const SUMMARY = "RAILWAY_ACCEPTANCE_SUMMARY ";
const READINESS_BUDGET_MS = 60_000;

function driverError(
  code: string,
  errno: number,
  message: string,
  extra: Partial<DriverError> = {}
): DriverError {
  return Object.assign(new Error(message), { code, errno, ...extra });
}

const serverShutdown = () =>
  driverError("ER_SERVER_SHUTDOWN", 1053, "Server shutdown in progress", {
    sqlState: "08S01",
    fatal: true,
  });
const connectionRefused = () =>
  driverError("ECONNREFUSED", -111, "connect ECONNREFUSED 10.250.0.7:3306", {
    fatal: true,
  });

function passingReport(): Record<string, unknown> {
  return {
    completed: true,
    passed: 172,
    skipped: 0,
    checks: [],
    failedCheck: null,
    database: "real MySQL",
    cache: "real Redis",
    providerCalls: 0,
  };
}

interface Summary {
  [key: string]: unknown;
  exitCode: number;
  cause?: string | null;
  failures?: string[];
  gates?: { login: { status: string; reason: string | null } };
  cleanup?: { mysql: string; redis: string };
  errors?: Array<{ stage: string; code: string | null; message: string }>;
  mysqlReadiness?: { ready: boolean; attempts: number; waitedMs: number };
}

interface RunResult {
  exitCode: number | undefined;
  lines: string[];
  streams: Record<"info" | "error" | "warn" | "log", string[]>;
  summary: Summary | null;
  elapsedMs: number;
}

async function runRunner(): Promise<RunResult> {
  vi.resetModules();
  const lines: string[] = [];
  const streams: RunResult["streams"] = {
    info: [],
    error: [],
    warn: [],
    log: [],
  };
  for (const method of ["info", "error", "warn", "log"] as const)
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      const line = args
        .map(arg => (typeof arg === "string" ? arg : inspect(arg)))
        .join(" ");
      lines.push(line);
      streams[method].push(line);
    });
  const started = Date.now();
  process.exitCode = undefined;
  await import("../../../scripts/ci/railway-acceptance");
  for (let tick = 0; tick < 4_000 && process.exitCode === undefined; tick++) {
    await vi.advanceTimersByTimeAsync(250);
    await new Promise(resolve => setImmediate(resolve));
  }
  const exitCode =
    process.exitCode === undefined ? undefined : Number(process.exitCode);
  process.exitCode = undefined;
  const summaries = lines.filter(line => line.startsWith(SUMMARY));
  const result: RunResult = {
    exitCode,
    lines,
    streams,
    summary: summaries.length
      ? (JSON.parse(summaries[0].slice(SUMMARY.length)) as Summary)
      : null,
    elapsedMs: Date.now() - started,
  };
  // No run, whatever its outcome, may print a credential.
  for (const line of lines) {
    expect(line).not.toContain(MYSQL_PASSWORD);
    expect(line).not.toContain(REDIS_PASSWORD);
  }
  return result;
}

const drops = () =>
  world.mysql.queries.filter(sql => sql.startsWith("DROP DATABASE"));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("ACCEPTANCE_MYSQL_ADMIN_URL", ADMIN_URL);
  vi.stubEnv("ACCEPTANCE_REDIS_URL", REDIS_URL);
  vi.stubEnv("ACCEPTANCE_WEB_BASE_URL", WEB_URL);
  vi.stubEnv("ACCEPTANCE_DB_NAME", undefined);
  vi.stubEnv("ACCEPTANCE_REDIS_DB", undefined);
  vi.stubEnv("AIS_TRIGGER_POLICY_FILE", undefined);
  vi.stubEnv(
    "RAILWAY_GIT_COMMIT_SHA",
    "933c7efbed638104b30646274b651f7b32851bb5"
  );
  vi.stubEnv("RAILWAY_ENVIRONMENT_NAME", "production");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({ alive: true }, { status: 200, statusText: "OK" })
    )
  );
  world.mysql.connectAttempts = [];
  world.mysql.connectFailure = null;
  world.mysql.connections = [];
  world.mysql.queries = [];
  world.mysql.failQuery = null;
  world.mysql.stallQuery = null;
  world.mysql.stallConnect = false;
  world.mysql.stalledEnds = [];
  world.mysql.hangingEnds = 0;
  world.mysql.unboundedStalls = 0;
  world.mysql.queuedBehindStall = 0;
  world.redis.instances = [];
  world.redis.connectError = null;
  world.redis.flushes = [];
  world.redis.flushError = null;
  world.children = { migrate: 0, verify: 0, suite: 0 };
  world.onChild = null;
  world.spawned = [];
  world.report = passingReport();
  world.reportText = null;
  world.login = null;
});

afterEach(() => {
  process.exitCode = undefined;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("railway acceptance runner: the passing run", () => {
  it("passes only with every gate and cleanup recorded, and keeps the existing evidence", async () => {
    const run = await runRunner();

    expect(run.exitCode).toBe(0);
    expect(run.summary).not.toBeNull();
    const summary = run.summary as Summary;
    expect(summary.exitCode).toBe(0);
    expect(summary.cause).toBeNull();
    expect(summary.failures).toEqual([]);
    expect(summary.gates).toEqual({
      login: { status: "passed", reason: null },
    });
    expect(summary.cleanup).toEqual({ mysql: "dropped", redis: "flushed" });
    // The fields earlier receipts carried are still there, unchanged in shape.
    expect(summary).toMatchObject({
      runner: "railway-acceptance",
      source: "933c7efbed638104b30646274b651f7b32851bb5",
      environment: "production",
      diagnosis: {
        mysql: { host: "mysql.railway.internal", version: "9.7.4" },
        redis: { host: "redis.railway.internal", databaseIndex: 9 },
      },
      webWait: { reachable: true },
      login: { passed: true, sessionAccepted: true },
      acceptance: { completed: true, passed: 172, skipped: 0 },
    });
    expect(world.spawned.map(child => child.kind)).toEqual([
      "migrate",
      "verify",
      "suite",
    ]);
    // The suite still gets exactly the CI variables plus PATH and HOME.
    expect(Object.keys(world.spawned[2].env).sort()).toEqual(
      [
        "AIS_DISPOSABLE_DATABASE",
        "DATABASE_URL",
        "HOME",
        "JWT_SECRET",
        "LOG_LEVEL",
        "NODE_ENV",
        "PATH",
        "REDIS_URL",
      ].sort()
    );
    expect(drops()).toHaveLength(2);
    expect(world.mysql.queries.at(-1)).toBe(
      "DROP DATABASE IF EXISTS `ais_acceptance_test`"
    );
    expect(world.redis.flushes).toEqual(["ready", "ready"]);
  });
});

describe("railway acceptance runner: the login gate", () => {
  it("fails closed when ACCEPTANCE_WEB_BASE_URL is absent", async () => {
    vi.stubEnv("ACCEPTANCE_WEB_BASE_URL", undefined);

    const run = await runRunner();

    expect(run.exitCode).not.toBe(0);
    expect(run.exitCode).toBeDefined();
    const summary = run.summary as Summary;
    expect(summary.exitCode).toBe(run.exitCode);
    expect(summary.gates?.login.status).toBe("skipped");
    expect(summary.gates?.login.reason).toMatch(/ACCEPTANCE_WEB_BASE_URL/);
    expect(summary.failures).toContain("login_skipped");
    expect(summary.cause).toBe("login_skipped");
    // The rest of the evidence is still gathered and cleaned up.
    expect(summary).toMatchObject({ acceptance: { passed: 172 } });
    expect(summary.cleanup).toEqual({ mysql: "dropped", redis: "flushed" });
    expect(
      run.lines.some(line =>
        /ACCEPTANCE_WEB_BASE_URL.*(required|not accepted)/.test(line)
      )
    ).toBe(true);
  });

  it("records a failed login journey as failed with its reason", async () => {
    world.login = {
      passed: false,
      registerStatus: 200,
      loginStatus: 401,
      sessionIssued: false,
      sessionAccepted: false,
      logoutStatus: null,
      cleanup: "deleted (users=1)",
      latencyMs: 30,
      error: "auth.login returned 401",
    };

    const run = await runRunner();

    expect(run.exitCode).toBe(1);
    const summary = run.summary as Summary;
    expect(summary.gates?.login).toEqual({
      status: "failed",
      reason: "auth.login returned 401",
    });
    expect(summary.cause).toBe("login_failed");
  });
});

describe("railway acceptance runner: cleanup verdicts", () => {
  it("fails when the disposable database cannot be dropped", async () => {
    let dropCount = 0;
    world.mysql.failQuery = sql => {
      if (!sql.startsWith("DROP DATABASE")) return null;
      dropCount += 1;
      return dropCount === 2
        ? driverError(
            "ER_DBACCESS_DENIED_ERROR",
            1044,
            "Access denied for user 'root'@'%' to database 'ais_acceptance_test'"
          )
        : null;
    };

    const run = await runRunner();

    expect(run.exitCode).toBe(1);
    const summary = run.summary as Summary;
    expect(summary.exitCode).toBe(1);
    expect(summary.cleanup?.mysql).toBe("failed");
    expect(summary.failures).toContain("mysql_cleanup_failed");
    expect(summary.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          stage: "cleanup.mysql",
          code: "ER_DBACCESS_DENIED_ERROR",
        }),
      ])
    );
  });

  it("fails when Redis is not ready for cleanup instead of skipping it", async () => {
    world.onChild = kind => {
      if (kind === "suite") world.redis.instances[0].status = "reconnecting";
    };

    const run = await runRunner();

    expect(run.exitCode).toBe(1);
    const summary = run.summary as Summary;
    expect(summary.cleanup?.redis).toBe("not_ready");
    expect(summary.failures).toContain("redis_cleanup_not_ready");
    // Only the pre-run flush happened; nothing was sent to a non-ready client.
    expect(world.redis.flushes).toEqual(["ready"]);
  });

  it("fails when the Redis cleanup flush throws", async () => {
    world.redis.flushError = flush =>
      flush === 2
        ? new Error("READONLY You can't write against a replica.")
        : null;

    const run = await runRunner();

    expect(run.exitCode).toBe(1);
    const summary = run.summary as Summary;
    expect(summary.cleanup?.redis).toBe("failed");
    expect(summary.failures).toContain("redis_cleanup_failed");
  });

  it("keeps a credential echoed by a driver error out of the logs and the summary", async () => {
    let dropCount = 0;
    world.mysql.failQuery = sql => {
      if (!sql.startsWith("DROP DATABASE")) return null;
      dropCount += 1;
      return dropCount === 2
        ? driverError("ER_UNKNOWN", 1105, `cleanup failed against ${ADMIN_URL}`)
        : null;
    };

    const run = await runRunner();

    // runRunner already asserts no line carries either password.
    expect(run.exitCode).toBe(1);
    expect(run.summary?.cleanup?.mysql).toBe("failed");
  });
});

describe("railway acceptance runner: the cleanup DROP is bounded", () => {
  const DROP_TIMEOUT_MS = 30_000;
  // The first DROP precedes CREATE; only the cleanup DROPs (the second and
  // later) stall here.
  const stalledStarts: number[] = [];
  const stallCleanupDrops = (stalls: number) => {
    let drops = 0;
    stalledStarts.length = 0;
    world.mysql.stallQuery = sql => {
      if (!sql.startsWith("DROP DATABASE")) return false;
      drops += 1;
      const stall = drops >= 2 && drops < 2 + stalls;
      if (stall) stalledStarts.push(Date.now());
      return stall;
    };
  };

  it("fails the cleanup within its limits when the DROP never returns", async () => {
    stallCleanupDrops(2);
    let suiteEndedAt = 0;
    world.onChild = kind => {
      if (kind === "suite") suiteEndedAt = Date.now();
    };

    const run = await runRunner();

    expect(run.exitCode).toBe(1);
    const summary = run.summary as Summary;
    expect(summary.cleanup?.mysql).toBe("failed");
    expect(summary.failures).toEqual(
      expect.arrayContaining(["mysql_unavailable", "mysql_cleanup_failed"])
    );
    // Both cleanup DROPs carried the limit; nothing waited without one.
    expect(world.mysql.unboundedStalls).toBe(0);
    expect(world.mysql.stalledEnds).toHaveLength(2);
    // Each connection left with a timed-out DROP was closed at the socket,
    // and none was ended, which would wait forever.
    expect(world.mysql.hangingEnds).toBe(0);
    const stuck = world.mysql.connections.filter(c => c.stuck);
    expect(stuck).toHaveLength(2);
    for (const connection of stuck) expect(connection.socketClosed).toBe(true);
    // Each stalled DROP ends exactly at its own limit, and the whole cleanup
    // (two DROPs and one bounded reconnection) stays within its bound.
    expect(
      world.mysql.stalledEnds.map((ended, n) => ended - stalledStarts[n])
    ).toEqual([DROP_TIMEOUT_MS, DROP_TIMEOUT_MS]);
    for (const ended of world.mysql.stalledEnds)
      expect(ended - suiteEndedAt).toBeLessThanOrEqual(
        2 * DROP_TIMEOUT_MS + READINESS_BUDGET_MS
      );
  });

  it("drops the database on the one reconnection when only the first DROP stalls", async () => {
    stallCleanupDrops(1);

    const run = await runRunner();

    expect(run.exitCode).toBe(1);
    const summary = run.summary as Summary;
    expect(summary.cleanup?.mysql).toBe("dropped");
    expect(summary.failures).toContain("mysql_unavailable");
    expect(summary.failures).not.toContain("mysql_cleanup_failed");
    expect(world.mysql.unboundedStalls).toBe(0);
    expect(world.mysql.stalledEnds).toHaveLength(1);
    expect(drops()).toHaveLength(3);
    expect(world.mysql.hangingEnds).toBe(0);
    for (const connection of world.mysql.connections.filter(c => c.stuck))
      expect(connection.socketClosed).toBe(true);
  });
});

describe("railway acceptance runner: every admin statement before the run is bounded", () => {
  const STATEMENT_TIMEOUT_MS = 30_000;
  const DROP_SQL = "DROP DATABASE IF EXISTS `ais_acceptance_test`";
  // Stalls only the first statement that matches; every later statement,
  // including the cleanup DROPs, answers. Records when the stall began.
  let stallStartedAt = 0;
  const stallFirst = (prefix: string) => {
    let stalled = false;
    stallStartedAt = 0;
    world.mysql.stallQuery = sql => {
      if (stalled || !sql.startsWith(prefix)) return false;
      stalled = true;
      stallStartedAt = Date.now();
      return true;
    };
  };
  // The one statement stalled exactly for the limit, nothing waited without
  // a limit or behind the stalled statement, nothing was spawned, and the
  // stuck connection was closed at the socket, never ended.
  const expectBoundedStall = (run: RunResult) => {
    expect(run.exitCode).toBe(1);
    expect(world.mysql.unboundedStalls).toBe(0);
    expect(world.mysql.queuedBehindStall).toBe(0);
    expect(world.mysql.stalledEnds).toHaveLength(1);
    expect(world.mysql.stalledEnds[0] - stallStartedAt).toBe(
      STATEMENT_TIMEOUT_MS
    );
    expect(world.spawned).toEqual([]);
    expect(world.mysql.hangingEnds).toBe(0);
    const stuck = world.mysql.connections.filter(c => c.stuck);
    expect(stuck).toHaveLength(1);
    expect(stuck[0].socketClosed).toBe(true);
    const summary = run.summary as Summary;
    expect(summary.cause).toBe("mysql_unavailable");
    return summary;
  };

  it.each([
    { statement: "the DROP before CREATE", prefix: "DROP DATABASE" },
    { statement: "the CREATE", prefix: "CREATE DATABASE" },
  ])(
    "ends as mysql_unavailable when $statement never returns, and drops the database on the reconnection",
    async ({ prefix }) => {
      stallFirst(prefix);

      const run = await runRunner();

      const summary = expectBoundedStall(run);
      expect(summary.errors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            stage: "mysql.create",
            code: "PROTOCOL_SEQUENCE_TIMEOUT",
          }),
        ])
      );
      expect(run.elapsedMs).toBeLessThanOrEqual(
        READINESS_BUDGET_MS + 2 * STATEMENT_TIMEOUT_MS + READINESS_BUDGET_MS
      );
      // The database may exist, so cleanup owes a DROP. It ran once more,
      // on the one reconnection, not on the stuck admin connection.
      expect(summary.cleanup?.mysql).toBe("dropped");
      expect(drops()).toHaveLength(2);
      const [admin, retry] = world.mysql.connections;
      expect(world.mysql.connections).toHaveLength(2);
      expect(admin.stuck).toBe(true);
      expect(retry.stuck).toBe(false);
      expect(retry.queries.at(-1)).toBe(DROP_SQL);
      expect(admin.queries.filter(sql => sql === DROP_SQL)).toHaveLength(1);
    }
  );

  it("ends as mysql_unavailable when SELECT VERSION never returns", async () => {
    stallFirst("SELECT VERSION");

    const run = await runRunner();

    const summary = expectBoundedStall(run);
    expect(summary.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          stage: "mysql.diagnose",
          code: "PROTOCOL_SEQUENCE_TIMEOUT",
        }),
      ])
    );
    // Nothing was created, so nothing is dropped.
    expect(summary.cleanup?.mysql).toBe("not_created");
    expect(drops()).toEqual([]);
  });

  it.each([
    {
      statement: "the application-schema lookup",
      prefix: "SELECT TABLE_SCHEMA",
      adminUrl: `mysql://root:${MYSQL_PASSWORD}@mysql.railway.internal:3306`,
    },
    {
      statement: "a synthetic-account DELETE",
      prefix: "DELETE FROM",
      adminUrl: ADMIN_URL,
    },
  ])(
    "fails the login and never queries the held connection again when $statement never returns",
    async ({ prefix, adminUrl }) => {
      vi.stubEnv("ACCEPTANCE_MYSQL_ADMIN_URL", adminUrl);
      stallFirst(prefix);

      const run = await runRunner();

      const summary = expectBoundedStall(run);
      expect(summary.gates?.login.status).toBe("failed");
      expect(summary.failures).toEqual(
        expect.arrayContaining(["login_failed", "mysql_unavailable"])
      );
      // The run stops before CREATE instead of queueing it behind the
      // stalled statement, so no database exists and none is dropped.
      expect(summary.errors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            stage: "mysql.create",
            code: "PROTOCOL_SEQUENCE_TIMEOUT",
          }),
        ])
      );
      expect(
        world.mysql.queries.some(sql => sql.startsWith("CREATE DATABASE"))
      ).toBe(false);
      expect(drops()).toEqual([]);
      expect(summary.cleanup?.mysql).toBe("not_created");
    }
  );
});

describe("railway acceptance runner: a held admin connection after the login cleanup", () => {
  it("closes the held connection at the socket when the Redis flush fails after a stalled DELETE", async () => {
    let stalled = false;
    world.mysql.stallQuery = sql => {
      if (stalled || !sql.startsWith("DELETE FROM")) return false;
      stalled = true;
      return true;
    };
    world.redis.flushError = flush =>
      flush === 1
        ? Object.assign(new Error("flush refused"), { code: "ERR" })
        : null;

    const run = await runRunner();

    // The run fails in redis.flush, outside a MySQL stage, so the admin
    // connection is not marked lost; teardown must still close it at the
    // socket, because end() would wait behind the stalled DELETE forever.
    expect(run.exitCode).toBe(1);
    expect(world.mysql.queuedBehindStall).toBe(0);
    expect(world.mysql.hangingEnds).toBe(0);
    const stuck = world.mysql.connections.filter(c => c.stuck);
    expect(stuck).toHaveLength(1);
    expect(stuck[0].socketClosed).toBe(true);
    expect(world.spawned).toEqual([]);
    expect((run.summary as Summary).cleanup?.mysql).toBe("not_created");
  });

  it("keeps using the connection when a DELETE fails with an ordinary error, not a timeout", async () => {
    world.mysql.failQuery = sql =>
      sql.startsWith("DELETE FROM")
        ? Object.assign(
            new Error("Lock wait timeout exceeded; try restarting transaction"),
            { code: "ER_LOCK_WAIT_TIMEOUT", errno: 1205 }
          )
        : null;

    const run = await runRunner();

    // Only a statement the limit ended holds the connection. Here the login
    // fails on its cleanup, but the run still creates, migrates and drops.
    expect(run.exitCode).toBe(1);
    const summary = run.summary as Summary;
    expect(summary.failures).toEqual(["login_failed"]);
    expect(
      world.mysql.queries.some(sql => sql.startsWith("CREATE DATABASE"))
    ).toBe(true);
    expect(world.spawned.map(child => child.kind)).toEqual([
      "migrate",
      "verify",
      "suite",
    ]);
    expect(summary.cleanup?.mysql).toBe("dropped");
  });
});

describe("railway acceptance runner: MySQL availability", () => {
  it("ends as a named mysql_unavailable failure when MySQL never becomes ready", async () => {
    world.mysql.connectFailure = () => serverShutdown();

    const run = await runRunner();

    expect(run.exitCode).toBe(1);
    expect(run.summary).not.toBeNull();
    const summary = run.summary as Summary;
    expect(summary.exitCode).toBe(1);
    expect(summary.cause).toBe("mysql_unavailable");
    expect(summary.cleanup).toEqual({
      mysql: "not_created",
      redis: "not_used",
    });
    expect(summary.gates?.login.status).toBe("skipped");
    expect(summary.mysqlReadiness).toMatchObject({ ready: false });
    expect(summary.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "ER_SERVER_SHUTDOWN" }),
      ])
    );
    // A short, bounded wait: several attempts, none after the budget.
    expect(world.mysql.connectAttempts.length).toBeGreaterThan(1);
    const first = world.mysql.connectAttempts[0];
    const last = world.mysql.connectAttempts.at(-1) as number;
    expect(last - first).toBeLessThanOrEqual(READINESS_BUDGET_MS);
    expect(world.spawned).toEqual([]);
    expect(drops()).toEqual([]);
  });

  it("waits briefly for a restarting MySQL and then runs normally", async () => {
    world.mysql.connectFailure = attempt =>
      attempt === 1
        ? serverShutdown()
        : attempt === 2
          ? connectionRefused()
          : null;

    const run = await runRunner();

    expect(run.exitCode).toBe(0);
    const summary = run.summary as Summary;
    expect(summary.cause).toBeNull();
    expect(summary.mysqlReadiness).toMatchObject({ ready: true, attempts: 3 });
    expect(run.lines.some(line => /mysql not ready/i.test(line))).toBe(true);
  });

  it("names MySQL as the cause when it shuts down during the migration (13 December replay)", async () => {
    let restartedAt = 0;
    world.mysql.connectFailure = () =>
      restartedAt && Date.now() < restartedAt ? connectionRefused() : null;
    world.onChild = kind => {
      if (kind !== "migrate") return;
      for (const connection of world.mysql.connections)
        connection.dead = serverShutdown;
      restartedAt = Date.now() + 13_000;
    };
    world.children.migrate = 1;

    const run = await runRunner();

    expect(run.exitCode).toBe(1);
    const summary = run.summary as Summary;
    expect(summary.exitCode).toBe(1);
    expect(summary.cause).toBe("mysql_unavailable");
    expect(summary.failures).toEqual(
      expect.arrayContaining(["mysql_unavailable", "migration_failed"])
    );
    expect(summary.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "ER_SERVER_SHUTDOWN" }),
      ])
    );
    // MySQL came back within the bounded wait, so the disposable database was
    // dropped over a fresh connection; the run still fails.
    expect(summary.cleanup?.mysql).toBe("dropped");
    expect(world.spawned.map(child => child.kind)).toEqual(["migrate"]);
  });

  it("never passes when the admin connection is lost while the suite runs", async () => {
    world.onChild = kind => {
      if (kind !== "suite") return;
      for (const connection of world.mysql.connections) {
        connection.closed = true;
        connection.emit(
          "error",
          driverError(
            "PROTOCOL_CONNECTION_LOST",
            0,
            "Connection lost: The server closed the connection.",
            { fatal: true }
          )
        );
      }
    };

    const run = await runRunner();

    expect(run.exitCode).toBe(1);
    const summary = run.summary as Summary;
    expect(summary.cause).toBe("mysql_unavailable");
    expect(summary.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          stage: "mysql.connection",
          code: "PROTOCOL_CONNECTION_LOST",
        }),
      ])
    );
    expect(summary.cleanup?.mysql).toBe("dropped");
  });
});

describe("railway acceptance runner: refused configuration", () => {
  it("still prints a summary with a named cause", async () => {
    vi.stubEnv("ACCEPTANCE_REDIS_DB", "0");

    const run = await runRunner();

    expect(run.exitCode).toBe(1);
    const summary = run.summary as Summary;
    expect(summary.cause).toBe("configuration_invalid");
    expect(summary.cleanup).toEqual({
      mysql: "not_created",
      redis: "not_used",
    });
    expect(world.mysql.connectAttempts).toEqual([]);
  });
});

const normalize = (line: string) =>
  line.replace(/node v[\d.]+/, "node vX").replace(/\d+ms\b/g, "Nms");
const summaryLines = (lines: string[]) =>
  lines.filter(line => line.startsWith(SUMMARY));
const OLD_SUMMARY_KEYS = [
  "runner",
  "source",
  "environment",
  "diagnosis",
  "webWait",
  "web",
  "login",
  "timings",
  "acceptance",
  "exitCode",
];

describe("railway acceptance runner: all-success parity", () => {
  it("prints the same PASS lines and keeps every earlier summary field", async () => {
    const run = await runRunner();

    expect(run.exitCode).toBe(0);
    expect(
      run.streams.info.filter(line => !line.startsWith(SUMMARY)).map(normalize)
    ).toEqual([
      "[railway-acceptance] starting on node vX, source 933c7efbed638104b30646274b651f7b32851bb5",
      "[railway-acceptance] mysql mysql.railway.internal:3306 database=ais_acceptance_test; redis redis.railway.internal:6379 db=9",
      "[railway-acceptance] mysql 9.7.4 (Nms), redis 8.2.13 (Nms)",
      "[railway-acceptance] web reachable after 1 attempt(s) in Nms",
      "[railway-acceptance] web /api/rest/health/live -> 200 (Nms)",
      "[railway-acceptance] web /api/rest/health/ready -> 200 (Nms)",
      "[railway-acceptance] web /api/rest/health -> 200 (Nms)",
      "[railway-acceptance] login journey PASS: register 200, login 200, session accepted, logout 200, cleanup deleted (refresh_tokens=1, security_events=1, login_attempts=1, users=1)",
      "[railway-acceptance] apply migration journal",
      "[railway-acceptance] verify journal matches declared schema",
      "[railway-acceptance] run live acceptance suite",
      "[railway-acceptance] dropped ais_acceptance_test",
    ]);
    expect(
      run.streams.error.filter(line => !line.startsWith(SUMMARY)).map(normalize)
    ).toEqual([
      "[railway-acceptance] starting on node vX, source 933c7efbed638104b30646274b651f7b32851bb5",
    ]);
    expect(run.streams.warn).toEqual([]);

    const summary = run.summary as Summary;
    expect(
      Object.keys(summary).filter(key => OLD_SUMMARY_KEYS.includes(key))
    ).toEqual(OLD_SUMMARY_KEYS);
    expect(summary.web).toEqual(
      [
        "/api/rest/health/live",
        "/api/rest/health/ready",
        "/api/rest/health",
      ].map(path => ({
        path,
        status: 200,
        latencyMs: expect.any(Number),
        body: { alive: true },
        error: null,
      }))
    );
    expect(summary.login).toEqual({
      passed: true,
      registerStatus: 200,
      loginStatus: 200,
      sessionIssued: true,
      sessionAccepted: true,
      logoutStatus: 200,
      cleanup:
        "deleted (refresh_tokens=1, security_events=1, login_attempts=1, users=1)",
      latencyMs: 12,
      error: null,
    });
    expect(summary.acceptance).toEqual({
      completed: true,
      passed: 172,
      skipped: 0,
      failedCheck: null,
      database: "real MySQL",
      cache: "real Redis",
      providerCalls: 0,
    });
  });
});

describe("railway acceptance runner: exactly one summary", () => {
  it.each([
    ["the passing run", () => undefined],
    [
      "a missing web base URL",
      () => vi.stubEnv("ACCEPTANCE_WEB_BASE_URL", undefined),
    ],
    [
      "MySQL never ready",
      () => {
        world.mysql.connectFailure = () => serverShutdown();
      },
    ],
    ["a refused configuration", () => vi.stubEnv("ACCEPTANCE_REDIS_DB", "0")],
    [
      "a failing suite",
      () => {
        world.children.suite = 1;
      },
    ],
  ])("prints one summary per stream for %s", async (_name, arrange) => {
    arrange();

    const run = await runRunner();

    expect(summaryLines(run.streams.info)).toHaveLength(1);
    expect(summaryLines(run.streams.error)).toHaveLength(1);
    expect(summaryLines(run.streams.error)).toEqual(
      summaryLines(run.streams.info)
    );
    expect(summaryLines(run.lines)).toHaveLength(2);
  });
});

describe("railway acceptance runner: the suite and its report", () => {
  it("fails when the suite fails (M07)", async () => {
    world.children.suite = 1;
    world.report = {
      ...passingReport(),
      completed: false,
      passed: 40,
      failedCheck: "wallet payment boundary",
    };

    const run = await runRunner();

    expect(run.exitCode).toBe(1);
    const summary = run.summary as Summary;
    expect(summary.exitCode).toBe(1);
    expect(summary.cause).toBe("acceptance_failed");
    expect(summary.failures).toContain("acceptance_failed");
    expect(summary.cleanup).toEqual({ mysql: "dropped", redis: "flushed" });
  });

  it("fails when the suite exits 0 but writes no report", async () => {
    world.report = null;

    const run = await runRunner();

    expect(run.exitCode).toBe(1);
    const summary = run.summary as Summary;
    expect(summary.cause).toBe("acceptance_report_missing");
    expect(summary.acceptance).toBeNull();
  });

  it("fails when the report cannot be parsed", async () => {
    world.reportText = '{"completed": true, "passed": 17';

    const run = await runRunner();

    expect(run.exitCode).toBe(1);
    expect(run.summary?.cause).toBe("acceptance_report_missing");
  });

  it.each([
    ["no counts", { completed: true }],
    ["not completed", { ...passingReport(), completed: false }],
    ["zero passed", { ...passingReport(), passed: 0 }],
    ["skipped checks", { ...passingReport(), skipped: 3 }],
    ["counts that are not numbers", { ...passingReport(), passed: "172" }],
  ])(
    "fails when the report has %s although the suite exits 0",
    async (_name, report) => {
      world.report = report;

      const run = await runRunner();

      expect(run.exitCode).toBe(1);
      expect(run.summary?.cause).toBe("acceptance_report_invalid");
    }
  );

  it("names a schema verification failure (M14)", async () => {
    world.children.verify = 1;

    const run = await runRunner();

    expect(run.exitCode).toBe(1);
    const summary = run.summary as Summary;
    expect(summary.cause).toBe("schema_verification_failed");
    expect(summary.failures).toEqual(["schema_verification_failed"]);
    expect(world.spawned.map(child => child.kind)).toEqual([
      "migrate",
      "verify",
    ]);
    expect(summary.cleanup).toEqual({ mysql: "dropped", redis: "flushed" });
  });

  it("names a migration failure while MySQL stays up", async () => {
    world.children.migrate = 1;

    const run = await runRunner();

    expect(run.exitCode).toBe(1);
    const summary = run.summary as Summary;
    expect(summary.cause).toBe("migration_failed");
    expect(summary.failures).toEqual(["migration_failed"]);
    expect(summary.cleanup).toEqual({ mysql: "dropped", redis: "flushed" });
  });
});

describe("railway acceptance runner: redaction, one layer at a time", () => {
  it.each([
    [
      "a configured credential on its own",
      `auth refused while ${MYSQL_PASSWORD} was in use`,
      MYSQL_PASSWORD,
    ],
    [
      "credentials inside another URL",
      "upstream https://svc:Hunter2-upstream@auth.internal/x failed",
      "Hunter2-upstream",
    ],
    [
      "an Authorization header",
      "rejected Authorization: Basic c3ZjOnMzY3JldA==",
      "c3ZjOnMzY3JldA==",
    ],
    [
      "a bearer token",
      "verification failed for Bearer opaque-token-77xQ",
      "opaque-token-77xQ",
    ],
    [
      "a Set-Cookie header",
      "Set-Cookie: ais_rt=cookievalue-55Lm; Path=/; HttpOnly",
      "cookievalue-55Lm",
    ],
    [
      "a session id",
      "session expired sid=s%3AsessionValue-31Kp.sig",
      "sessionValue-31Kp",
    ],
    [
      "a JWT",
      "invalid eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiI0MiJ9.c2lnbmF0dXJlLTk5",
      "eyJzdWIiOiI0MiJ9",
    ],
    [
      "AIS's own bare session cookie",
      "session rejected app_session_id=appSessionValue-62Qd",
      "appSessionValue-62Qd",
    ],
    [
      "a prefixed session id header",
      "upstream refused x-session-id: headerSession-18Wv",
      "headerSession-18Wv",
    ],
    [
      "a PHP session id",
      "proxy replied PHPSESSID=phpSessionValue-40Tn",
      "phpSessionValue-40Tn",
    ],
    [
      "a prefixed CSRF cookie",
      "token mismatch __Host-csrf=csrfValue-93Kr",
      "csrfValue-93Kr",
    ],
    [
      "a bare sessid",
      "legacy proxy echoed sessid=bareSessid-27Hc",
      "bareSessid-27Hc",
    ],
    [
      "an XSRF token cookie",
      "rejected XSRF-TOKEN=xsrfValue-51Pz",
      "xsrfValue-51Pz",
    ],
    [
      "a prefixed bare XSRF cookie",
      "token mismatch __Host-xsrf=hostXsrf-64Dm",
      "hostXsrf-64Dm",
    ],
  ])(
    "removes %s from the login error, the gate and the logs",
    async (_name, serverText, secret) => {
      world.login = {
        passed: false,
        registerStatus: 200,
        loginStatus: 500,
        sessionIssued: false,
        sessionAccepted: false,
        logoutStatus: null,
        cleanup: "deleted (users=1)",
        latencyMs: 9,
        error: serverText,
      };

      const run = await runRunner();

      expect(run.exitCode).toBe(1);
      for (const line of run.lines) expect(line).not.toContain(secret);
      const summary = run.summary as Summary & {
        login: { error: string };
      };
      expect(summary.login.error).toContain("[redacted]");
      expect(summary.gates?.login.reason).toContain("[redacted]");
      expect(summary.cause).toBe("login_failed");
    }
  );
});

describe("railway acceptance runner: redaction leaves ordinary names alone", () => {
  it("keeps values whose names only resemble a session, CSRF or token name", async () => {
    const kept = [
      "x-request-id: keepRequest-1",
      "consider=keepConsider-2",
      "outside: keepOutside-3",
      "valid=keepValid-4",
      "mysid=keepMysid-5",
      "rapid=keepRapid-6",
    ];
    world.login = {
      passed: false,
      registerStatus: 200,
      loginStatus: 500,
      sessionIssued: false,
      sessionAccepted: false,
      logoutStatus: null,
      cleanup: "deleted (users=1)",
      latencyMs: 9,
      error: `upstream said ${kept.join(" ")}`,
    };

    const run = await runRunner();

    const summary = run.summary as Summary & { login: { error: string } };
    for (const text of kept) expect(summary.login.error).toContain(text);
  });
});

describe("railway acceptance runner: redaction of the whole summary", () => {
  it("redacts server text in a health probe body without changing the verdict", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("upstream error sid=s%3Abody-session-88Zt", {
            status: 502,
          })
      )
    );

    const run = await runRunner();

    // Health probes are evidence, never a verdict.
    expect(run.exitCode).toBe(0);
    for (const line of run.lines)
      expect(line).not.toContain("body-session-88Zt");
    expect(run.summary?.web).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          status: 502,
          body: "upstream error sid=[redacted]",
        }),
      ])
    );
  });
});

describe("railway acceptance runner: the readiness wait is bounded", () => {
  it("closes each probe connection whose SELECT 1 timed out at the socket", async () => {
    world.mysql.stallQuery = sql => sql === "SELECT 1";

    const run = await runRunner();

    expect(run.exitCode).toBe(1);
    const stuck = world.mysql.connections.filter(c => c.stuck);
    expect(stuck.length).toBeGreaterThan(0);
    for (const connection of stuck) expect(connection.socketClosed).toBe(true);
    expect(world.mysql.hangingEnds).toBe(0);
  });

  it("stops within 60 s against a server that connects but never answers", async () => {
    world.mysql.stallQuery = sql => sql === "SELECT 1";

    const run = await runRunner();

    expect(run.exitCode).toBe(1);
    const summary = run.summary as Summary;
    expect(summary.cause).toBe("mysql_unavailable");
    expect(summary.mysqlReadiness).toMatchObject({ ready: false });
    expect(summary.mysqlReadiness?.waitedMs).toBeLessThanOrEqual(
      READINESS_BUDGET_MS
    );
    expect(world.mysql.unboundedStalls).toBe(0);
    const first = world.mysql.connectAttempts[0];
    for (const ended of world.mysql.stalledEnds)
      expect(ended - first).toBeLessThanOrEqual(READINESS_BUDGET_MS);
    // The wait, then the four-second log flush, then one polling step.
    expect(run.elapsedMs).toBeLessThanOrEqual(READINESS_BUDGET_MS + 4_500);
  });

  it("stops within 60 s against a server whose handshake never completes", async () => {
    world.mysql.stallConnect = true;

    const run = await runRunner();

    expect(run.exitCode).toBe(1);
    const summary = run.summary as Summary;
    expect(summary.cause).toBe("mysql_unavailable");
    expect(summary.mysqlReadiness?.waitedMs).toBeLessThanOrEqual(
      READINESS_BUDGET_MS
    );
    expect(world.mysql.unboundedStalls).toBe(0);
    const first = world.mysql.connectAttempts[0];
    for (const ended of world.mysql.stalledEnds)
      expect(ended - first).toBeLessThanOrEqual(READINESS_BUDGET_MS);
  });

  it("bounds the cleanup reconnection the same way", async () => {
    let lostAt = 0;
    world.onChild = kind => {
      if (kind !== "suite") return;
      lostAt = Date.now();
      for (const connection of world.mysql.connections) {
        connection.closed = true;
        connection.emit(
          "error",
          driverError(
            "PROTOCOL_CONNECTION_LOST",
            0,
            "Connection lost: The server closed the connection.",
            { fatal: true }
          )
        );
      }
      world.mysql.stallQuery = sql => sql === "SELECT 1";
    };

    const run = await runRunner();

    expect(run.exitCode).toBe(1);
    const summary = run.summary as Summary;
    expect(summary.cause).toBe("mysql_unavailable");
    expect(summary.cleanup?.mysql).toBe("failed");
    expect(world.mysql.unboundedStalls).toBe(0);
    const cleanupStart = world.mysql.connectAttempts.find(at => at >= lostAt);
    expect(cleanupStart).toBeDefined();
    for (const ended of world.mysql.stalledEnds)
      expect(ended - (cleanupStart as number)).toBeLessThanOrEqual(
        READINESS_BUDGET_MS
      );
  });
});
