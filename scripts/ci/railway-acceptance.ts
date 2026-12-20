/** Railway acceptance runner.
 *
 * Runs the repository's live MySQL/Redis acceptance suite *inside* a Railway
 * environment, against the environment's own MySQL and Redis services, so the
 * evidence is about the deployed dependencies rather than a laptop or a CI
 * container. It is a one-shot process: it exits when the report is printed.
 *
 * What it deliberately is not:
 *
 *  - **Not the worker.** It starts no cron, imports nothing from
 *    `server/worker.ts`, and runs the suite that is proven to make zero
 *    provider calls. The staging runbook blocks the worker until provider
 *    boundaries are isolated; this runner does not touch that decision.
 *  - **Not a tenant of the application database.** It creates its own
 *    disposable `*_test` database on the same server, refuses to run if that
 *    name is the application's database, and drops it afterwards. The suite
 *    additionally refuses any database whose name does not end in `_test`.
 *    The one deliberate exception is the login journey below: it registers a
 *    synthetic account *through the deployed web* (so the web, not this
 *    runner, writes the row) and afterwards removes exactly that account's
 *    rows by id and e-mail. Nothing else in the application database is read
 *    or written.
 *  - **Not a sharer of the application's Redis keyspace.** It uses a separate
 *    logical database index (default 9; index 0 is refused because that is
 *    what the application uses) and flushes only that index.
 *  - **Not a carrier of credentials.** The suite is spawned with exactly the
 *    five variables CI passes it plus PATH and HOME. No provider key can reach
 *    it, because none is in its environment.
 *
 * Connection strings are never printed; hosts, ports and database names are.
 *
 * The verdict fails closed. Exit 0 needs all of these: the suite exited 0 and
 * left a complete report (completed, passed > 0, skipped 0), the
 * registered-user login journey ran and passed (so `ACCEPTANCE_WEB_BASE_URL`
 * is required), the disposable database was dropped, the Redis index was
 * flushed, and MySQL stayed available. Anything else exits non-zero, and every
 * outcome, including a refused configuration or an unavailable MySQL, ends with
 * one `RAILWAY_ACCEPTANCE_SUMMARY` line per stream that records the login
 * gate, both cleanups and a named `cause`. Server and driver text is redacted
 * (configured credentials, URL credentials, Authorization, bearer tokens,
 * cookies, session ids and JWTs) before it is logged or summarised. The only
 * wait is a bounded, logged one for MySQL to accept connections before the
 * first query (and before the cleanup DROP when the admin connection was
 * lost); every connect and probe timeout inside it ends by the same 60 s
 * deadline, and it never turns a failure into a pass.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createConnection,
  type Connection,
  type FieldPacket,
  type ResultSetHeader,
  type RowDataPacket,
} from "mysql2/promise";
import Redis from "ioredis";
import {
  runLoginJourney,
  type LoginJourneyReport,
  type SyntheticAccount,
} from "./railway-login-journey";
import { waitForWeb, type WebWaitReport } from "./railway-web-wait";
import {
  ACCEPTANCE_DATABASE_CHARSET,
  ACCEPTANCE_DATABASE_COLLATION,
  migrationChildEnv,
} from "./railway-acceptance-env";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SYSTEM_SCHEMAS = [
  "mysql",
  "information_schema",
  "performance_schema",
  "sys",
];
const DATABASE_NAME = /^[a-z0-9_]{1,40}_test$/;

/** MySQL may still be restarting when this one-shot starts (an account-wide
 * redeploy rolls every service at once). The runner waits at most this long,
 * logging each attempt, for the server to accept a connection and answer
 * `SELECT 1`. The same bounded wait precedes the cleanup DROP when the admin
 * connection was lost during the run. */
const MYSQL_READY_BUDGET_MS = 60_000;
const MYSQL_READY_INTERVAL_MS = 3_000;
const MYSQL_PROBE_TIMEOUT_MS = 15_000;
/** Every admin statement has its own limit (see {@link boundedQuery}): one
 * waiting on a lock or on a server that stopped answering must not hold the
 * run open. mysql2 ends such a query with PROTOCOL_SEQUENCE_TIMEOUT, which the
 * runner reads as unavailable; cleanup then answers with its one bounded
 * reconnection. */
const MYSQL_STATEMENT_TIMEOUT_MS = 30_000;
/** Timers fire late and the last failed step still has to be handled, so the
 * probes stop this much before the budget; the wait as a whole, measured on a
 * real clock, then stays inside {@link MYSQL_READY_BUDGET_MS}. */
const MYSQL_READY_MARGIN_MS = 1_000;

/** Driver and socket codes meaning the server is not there (stopping,
 * restarting or unreachable), as opposed to a statement it refused. */
const MYSQL_UNAVAILABLE = new Set([
  "ER_SERVER_SHUTDOWN",
  "ER_SERVER_OFFLINE_MODE",
  "PROTOCOL_CONNECTION_LOST",
  "PROTOCOL_SEQUENCE_TIMEOUT",
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
]);

/** Every way the run can fail, in the order the summary names its `cause`:
 * the most fundamental first, so a MySQL restart is not reported as a
 * migration defect. */
const FAILURE_CAUSES = [
  "configuration_invalid",
  "mysql_unavailable",
  "redis_unavailable",
  "mysql_error",
  "redis_error",
  "migration_failed",
  "schema_verification_failed",
  "acceptance_failed",
  "acceptance_report_missing",
  "acceptance_report_invalid",
  "login_failed",
  "login_skipped",
  "mysql_cleanup_failed",
  "redis_cleanup_not_ready",
  "redis_cleanup_failed",
  "runner_error",
] as const;
type FailureCause = (typeof FAILURE_CAUSES)[number];

interface GateRecord {
  status: "passed" | "failed" | "skipped";
  reason: string | null;
}
type MysqlCleanup = "dropped" | "failed" | "not_created";
type RedisCleanup = "flushed" | "failed" | "not_ready" | "not_used";

/** A failure as the summary carries it: where, the driver code, and bounded,
 * redacted text. Never an error object, which could carry a connection
 * string in one of its properties. */
interface ErrorRecord {
  stage: string;
  code: string | null;
  message: string;
}

interface MysqlReadiness {
  ready: boolean;
  attempts: number;
  waitedMs: number;
  lastCode: string | null;
}

/** Credentials parsed from the connection URLs, removed from any text this
 * runner prints. */
const SECRETS: string[] = [];

function rememberSecret(url: URL): void {
  if (!url.password) return;
  SECRETS.push(url.password);
  try {
    SECRETS.push(decodeURIComponent(url.password));
  } catch {
    // A malformed escape stays as written; the raw form is already listed.
  }
}

/** Pattern layers applied after the known secrets, each for a kind of value
 * that can arrive in driver or server text (a login journey error, a health
 * probe, a driver message) without being one of this runner's own secrets.
 * Values stop at quotes, backslashes and separators, so a redaction never
 * swallows the structure around it. */
const REDACTIONS: ReadonlyArray<readonly [RegExp, string]> = [
  // Credentials in any URL: scheme://user:password@host.
  [/([a-z][a-z0-9+.-]*:\/\/)[^\s/@"'\\]+@/gi, "$1[redacted]@"],
  // Authorization header values, whatever the scheme.
  [/\b(authorization["']?\s*[:=]\s*["']?)[^\r\n"'\\]+/gi, "$1[redacted]"],
  // Bearer tokens on their own.
  [/\b(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[redacted]"],
  // Cookie and Set-Cookie header values, to the end of the header.
  [/\b((?:set-)?cookie["']?\s*[:=]\s*["']?)[^\r\n"'\\]+/gi, "$1[redacted]"],
  // Session ids, CSRF values and tokens written as name=value or name: value,
  // also under a prefix such as app_session_id, x-session-id or __Host-csrf.
  [
    /(?<![A-Za-z0-9_.-])((?:[A-Za-z0-9_.-]*[_.-])?(?:sid|phpsessid|sessid|session(?:[_-]?(?:id|token))?|(?:access|refresh|id|csrf|xsrf)[_-]?token|csrf|xsrf|token|jwt))(["']?\s*[=:]\s*["']?)[^\s"'\\,;&]+/gi,
    "$1$2[redacted]",
  ],
  // JWT-shaped values.
  [/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[redacted]"],
];

function redact(text: string): string {
  let clean = text;
  for (const secret of SECRETS) clean = clean.split(secret).join("[redacted]");
  for (const [pattern, replacement] of REDACTIONS)
    clean = clean.replace(pattern, replacement);
  return clean;
}

/** Every string value in the summary passes through {@link redact}; keys and
 * structure are left alone, so the line stays valid JSON. */
function redactedJson(value: unknown): string {
  return JSON.stringify(value, (_key, field: unknown) =>
    typeof field === "string" ? redact(field) : field
  );
}

function errorCode(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && code ? code : null;
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return redact(message).replace(/\s+/g, " ").slice(0, 240);
}

function isMysqlUnavailable(error: unknown): boolean {
  const code = errorCode(error);
  if (code && MYSQL_UNAVAILABLE.has(code)) return true;
  if ((error as { errno?: unknown } | null)?.errno === 1053) return true;
  // mysql2's error for a connection that already died; it carries no code.
  return /connection is in closed state|Can't write in closed state/.test(
    error instanceof Error ? error.message : ""
  );
}

const sleep = (ms: number) =>
  new Promise<void>(resolve => setTimeout(resolve, ms));

interface Diagnosis {
  mysql: { host: string; port: string; version: string; latencyMs: number };
  redis: {
    host: string;
    port: string;
    version: string;
    latencyMs: number;
    databaseIndex: number;
  };
}

/** One health endpoint as seen from inside the private network. `body` is the
 * endpoint's own JSON (the health contract exposes per-dependency status and a
 * short error string, never a credential). */
interface WebProbe {
  path: string;
  status: number | null;
  latencyMs: number | null;
  body: unknown;
  error: string | null;
}

interface AcceptanceReport {
  completed: boolean;
  passed: number;
  skipped: number;
  failedCheck: string | null;
  database: string;
  cache: string;
  providerCalls: number;
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function describe(url: URL): string {
  return `${url.hostname}:${url.port || "(default)"}`;
}

/** Runs a repository script with a *replacement* environment, not an
 * inherited one, so nothing in this process's environment leaks into it. */
function run(
  label: string,
  args: string[],
  env: Record<string, string>
): Promise<number> {
  return new Promise(resolve => {
    console.info(`[railway-acceptance] ${label}`);
    const child = spawn(process.execPath, args, {
      cwd: ROOT,
      stdio: "inherit",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? tmpdir(),
        ...env,
      },
    });
    child.on("error", error => {
      console.error(
        `[railway-acceptance] ${label} failed to start: ${errorText(error)}`
      );
      resolve(1);
    });
    child.on("exit", (code, signal) => {
      if (signal) console.error(`[railway-acceptance] ${label} ${signal}`);
      resolve(code ?? 1);
    });
  });
}

async function diagnoseMysql(
  admin: Connection,
  adminUrl: URL
): Promise<Diagnosis["mysql"]> {
  const started = Date.now();
  const [rows] = await boundedQuery<RowDataPacket[]>(
    admin,
    "SELECT VERSION() AS version"
  );
  return {
    host: adminUrl.hostname,
    port: adminUrl.port || "3306",
    version: String(rows[0]?.version ?? "unknown"),
    latencyMs: Date.now() - started,
  };
}

async function diagnoseRedis(
  redis: Redis,
  redisUrl: URL,
  databaseIndex: number
): Promise<Diagnosis["redis"]> {
  const started = Date.now();
  await redis.ping();
  const latencyMs = Date.now() - started;
  const info = await redis.info("server");
  return {
    host: redisUrl.hostname,
    port: redisUrl.port || "6379",
    version: /redis_version:([^\r\n]+)/.exec(info)?.[1] ?? "unknown",
    latencyMs,
    databaseIndex,
  };
}

type MysqlConnectResult =
  | { connection: Connection; readiness: MysqlReadiness; error: null }
  | { connection: null; readiness: MysqlReadiness; error: unknown };

/** Time left before `deadline` for one connect or probe, never more than the
 * per-step timeout: no step inside the wait can outlive the wait. */
function boundedTimeout(deadline: number): number {
  return Math.max(1, Math.min(MYSQL_PROBE_TIMEOUT_MS, deadline - Date.now()));
}

/** Discards a MySQL connection that failed or timed out. mysql2 keeps a
 * timed-out query as the active command, so `end()` would never settle, and
 * its `destroy()` only half-closes the socket, which keeps the process alive
 * until the server finishes the statement. Closing the socket itself lets the
 * one-shot run exit on time. */
function closeHard(connection: Connection): void {
  connection.destroy();
  const core = (
    connection as unknown as {
      connection?: { stream?: { destroy?: () => void } };
    }
  ).connection;
  core?.stream?.destroy?.();
}

/** Connections that hold a timed-out statement. mysql2 keeps that statement as
 * the active command, so a later query on the same connection waits behind it
 * forever: its own timer only starts when it runs. Such a connection is never
 * queried again. */
const stalledConnections = new WeakSet<Connection>();

/** Runs one admin statement under {@link MYSQL_STATEMENT_TIMEOUT_MS}. A
 * connection already held by a timed-out statement is refused at once, with
 * the same code, so the caller treats it as unavailable instead of waiting. */
async function boundedQuery<T extends RowDataPacket[] | ResultSetHeader>(
  connection: Connection,
  sql: string,
  values?: unknown[]
): Promise<[T, FieldPacket[]]> {
  if (stalledConnections.has(connection))
    throw Object.assign(
      new Error("connection is held by an earlier timed-out statement"),
      { code: "PROTOCOL_SEQUENCE_TIMEOUT" }
    );
  try {
    return await connection.query<T>({
      sql,
      values,
      timeout: MYSQL_STATEMENT_TIMEOUT_MS,
    });
  } catch (error) {
    if (errorCode(error) === "PROTOCOL_SEQUENCE_TIMEOUT")
      stalledConnections.add(connection);
    throw error;
  }
}

/** Opens a MySQL connection that has answered `SELECT 1`, retrying only
 * unavailability (shutdown in progress, refused, reset, DNS not yet back,
 * a server that accepts connections but does not answer). The whole wait,
 * including every connect and probe timeout inside it, ends by
 * {@link MYSQL_READY_BUDGET_MS}. Any other error, or the budget running out,
 * is returned for the caller to record; nothing here decides a verdict.
 * `watch` is attached before the first query so a connection-level error can
 * never go unhandled. */
async function connectMysql(
  url: URL,
  purpose: string,
  watch: (connection: Connection) => void
): Promise<MysqlConnectResult> {
  const started = Date.now();
  const deadline = started + MYSQL_READY_BUDGET_MS - MYSQL_READY_MARGIN_MS;
  const readiness: MysqlReadiness = {
    ready: false,
    attempts: 0,
    waitedMs: 0,
    lastCode: null,
  };
  for (;;) {
    readiness.attempts += 1;
    let connection: Connection | null = null;
    try {
      connection = await createConnection({
        uri: url.toString(),
        connectTimeout: boundedTimeout(deadline),
      });
      watch(connection);
      await connection.query({
        sql: "SELECT 1",
        timeout: boundedTimeout(deadline),
      });
      readiness.ready = true;
      readiness.waitedMs = Date.now() - started;
      if (readiness.attempts > 1)
        console.info(
          `[railway-acceptance] mysql ready for ${purpose} after ${readiness.attempts} attempt(s) in ${readiness.waitedMs}ms`
        );
      return { connection, readiness, error: null };
    } catch (error) {
      if (connection) closeHard(connection);
      readiness.lastCode = errorCode(error);
      readiness.waitedMs = Date.now() - started;
      if (
        !isMysqlUnavailable(error) ||
        Date.now() + MYSQL_READY_INTERVAL_MS >= deadline
      )
        return { connection: null, readiness, error };
      console.warn(
        `[railway-acceptance] mysql not ready for ${purpose} (${readiness.lastCode ?? "unavailable"}), attempt ${readiness.attempts}; retrying in ${MYSQL_READY_INTERVAL_MS}ms (waited ${readiness.waitedMs}ms of ${MYSQL_READY_BUDGET_MS}ms)`
      );
      await sleep(MYSQL_READY_INTERVAL_MS);
    }
  }
}

/** Probes the web service's public health endpoints over the private network.
 *
 * This is read-only and unauthenticated by design: the endpoints are public,
 * they return per-dependency status rather than data, and the point is
 * evidence that the deployed web process is serving and which readiness
 * dependency, if any, is failing — the runbook's open question. A probe that
 * cannot connect is recorded as such and never fails the run. */
async function probeWeb(baseUrl: URL): Promise<WebProbe[]> {
  const probes: WebProbe[] = [];
  for (const path of [
    "/api/rest/health/live",
    "/api/rest/health/ready",
    "/api/rest/health",
  ]) {
    const started = Date.now();
    try {
      const response = await fetch(new URL(path, baseUrl), {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
      });
      const text = await response.text();
      let body: unknown = text.slice(0, 2000);
      try {
        body = JSON.parse(text);
      } catch {
        // Non-JSON stays as bounded text.
      }
      probes.push({
        path,
        status: response.status,
        latencyMs: Date.now() - started,
        body,
        error: null,
      });
    } catch (error) {
      probes.push({
        path,
        status: null,
        latencyMs: Date.now() - started,
        body: null,
        error: errorText(error),
      });
    }
    const last = probes[probes.length - 1];
    console.info(
      `[railway-acceptance] web ${path} -> ${last.status ?? "unreachable"} (${last.latencyMs}ms)${last.error ? `: ${last.error}` : ""}`
    );
  }
  return probes;
}

/** Finds the application database the deployed web writes to, so the synthetic
 * login account can be removed afterwards. The admin URL may name it; when it
 * does not, exactly one non-system, non-`_test` schema must own a `users`
 * table. Anything ambiguous refuses rather than guesses. */
async function applicationSchema(
  admin: Connection,
  fromUrl: string
): Promise<string> {
  if (fromUrl) return fromUrl;
  const [rows] = await boundedQuery<RowDataPacket[]>(
    admin,
    `SELECT TABLE_SCHEMA AS name FROM information_schema.TABLES
     WHERE TABLE_NAME = 'users' AND TABLE_SCHEMA NOT IN (?) AND TABLE_SCHEMA NOT LIKE '%\\_test'`,
    [SYSTEM_SCHEMAS]
  );
  const names = rows.map(row => String(row.name));
  if (names.length !== 1)
    throw new Error(
      `cannot identify the application database: ${names.length} candidates`
    );
  return names[0];
}

/** Removes exactly the rows the register/login journey created for the
 * synthetic account. The schema name passed the same identifier regex as the
 * disposable database, so interpolation is safe; every value is a parameter. */
function syntheticAccountCleanup(admin: Connection, schema: string) {
  if (!/^[a-z0-9_]{1,64}$/i.test(schema))
    throw new Error("application database name is not a plain identifier");
  return async (account: SyntheticAccount): Promise<string> => {
    const counts: string[] = [];
    const remove = async (table: string, where: string, params: unknown[]) => {
      const [result] = await boundedQuery<ResultSetHeader>(
        admin,
        `DELETE FROM \`${schema}\`.\`${table}\` WHERE ${where}`,
        params
      );
      counts.push(`${table}=${result.affectedRows ?? 0}`);
    };
    await remove("refresh_tokens", "userId = ?", [account.userId]);
    await remove("security_events", "userId = ?", [account.userId]);
    await remove("login_attempts", "email = ?", [account.email]);
    await remove("users", "id = ? AND email = ?", [
      account.userId,
      account.email,
    ]);
    if (!counts.includes("users=1"))
      throw new Error(`synthetic user row not removed (${counts.join(", ")})`);
    return `deleted (${counts.join(", ")})`;
  };
}

/** Drives the real register -> login -> session -> logout path through the
 * deployed web over the private network. Unlike the health probe this is a
 * verdict: the deployed web replica must complete a registered-user login
 * against the deployed auth service with its own credential, or the run fails. */
async function probeLogin(
  baseUrl: URL,
  admin: Connection,
  schemaFromUrl: string
): Promise<LoginJourneyReport> {
  const schema = await applicationSchema(admin, schemaFromUrl);
  const journey = await runLoginJourney(
    baseUrl,
    syntheticAccountCleanup(admin, schema)
  );
  // The error is server text and can carry a cookie, token or session id.
  const report: LoginJourneyReport = {
    ...journey,
    error: journey.error === null ? null : redact(journey.error),
  };
  console.info(
    `[railway-acceptance] login journey ${report.passed ? "PASS" : "FAIL"}: register ${report.registerStatus ?? "-"}, login ${report.loginStatus ?? "-"}, session ${report.sessionAccepted ? "accepted" : "not accepted"}, logout ${report.logoutStatus ?? "-"}, cleanup ${report.cleanup}${report.error ? `: ${report.error}` : ""}`
  );
  return report;
}

/** The suite's own report, or null when it is not a JSON object. */
function parseReport(text: string): AcceptanceReport | null {
  const value: unknown = JSON.parse(text);
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as AcceptanceReport)
    : null;
}

/** A report that can back a pass: the suite completed, counted at least one
 * passing check, and skipped none (every check in it is required). */
function reportComplete(report: AcceptanceReport): boolean {
  return (
    report.completed === true &&
    Number.isInteger(report.passed) &&
    report.passed > 0 &&
    report.skipped === 0
  );
}

/** One-shot containers can exit before the platform's log shipper has read
 * their last lines; the first Railway run left no deployment log at all, and
 * the migrate service shows the same gap. A short pause after the summary is
 * what makes the report reliably observable. Written to both streams so it
 * survives either one being dropped. */
const LOG_FLUSH_MS = 4_000;

function announce(line: string): void {
  console.info(line);
  console.error(line);
}

interface RunnerConfig {
  adminUrl: URL;
  databaseName: string;
  applicationDatabase: string;
  redisUrl: URL;
  databaseIndex: number;
  targetUrl: URL;
  webBase: URL | null;
}

function readConfig(): RunnerConfig {
  if (process.env.NODE_ENV === "production")
    throw new Error("The acceptance runner refuses to run as production");

  const adminUrl = new URL(required("ACCEPTANCE_MYSQL_ADMIN_URL"));
  rememberSecret(adminUrl);
  if (adminUrl.protocol !== "mysql:")
    throw new Error("ACCEPTANCE_MYSQL_ADMIN_URL must be a mysql:// URL");
  const databaseName =
    process.env.ACCEPTANCE_DB_NAME?.trim() || "ais_acceptance_test";
  if (!DATABASE_NAME.test(databaseName))
    throw new Error(
      "ACCEPTANCE_DB_NAME must be lowercase, at most 45 characters, and end in _test"
    );
  const applicationDatabase = adminUrl.pathname.replace(/^\//, "");
  if (applicationDatabase && applicationDatabase === databaseName)
    throw new Error(
      "ACCEPTANCE_DB_NAME is the application database; refusing to drop it"
    );

  const redisBase = new URL(required("ACCEPTANCE_REDIS_URL"));
  rememberSecret(redisBase);
  if (!/^rediss?:$/.test(redisBase.protocol))
    throw new Error("ACCEPTANCE_REDIS_URL must be a redis:// URL");
  const databaseIndex = Number(process.env.ACCEPTANCE_REDIS_DB ?? "9");
  if (
    !Number.isInteger(databaseIndex) ||
    databaseIndex < 1 ||
    databaseIndex > 15
  )
    throw new Error(
      "ACCEPTANCE_REDIS_DB must be an integer from 1 to 15; index 0 belongs to the application"
    );
  const redisUrl = new URL(redisBase);
  redisUrl.pathname = `/${databaseIndex}`;

  const targetUrl = new URL(adminUrl);
  targetUrl.pathname = `/${databaseName}`;

  // Optional to *parse*, not to pass: without it the login gate is recorded
  // as skipped and the run is not accepted (see the verdict in main).
  const webValue = process.env.ACCEPTANCE_WEB_BASE_URL?.trim();
  const webBase = webValue ? new URL(webValue) : null;

  return {
    adminUrl,
    databaseName,
    applicationDatabase,
    redisUrl,
    databaseIndex,
    targetUrl,
    webBase,
  };
}

async function main(): Promise<number> {
  announce(
    `[railway-acceptance] starting on node ${process.version}, source ${process.env.RAILWAY_GIT_COMMIT_SHA ?? "local"}`
  );

  let config: RunnerConfig | null = null;
  let stage = "configuration";
  let admin: Connection | null = null;
  let adminLost = false;
  let redis: Redis | null = null;
  let redisErrorSeen = false;
  let databaseCreated = false;
  let suiteExit: number | null = null;
  let exitCode = 1;
  let report: AcceptanceReport | null = null;
  let diagnosis: Diagnosis | null = null;
  let mysqlReadiness: MysqlReadiness | null = null;
  let web: WebProbe[] | null = null;
  let webWait: WebWaitReport | null = null;
  let login: LoginJourneyReport | null = null;
  let loginGate: GateRecord = {
    status: "skipped",
    reason: "the run stopped before the login journey",
  };
  const failures = new Set<FailureCause>();
  const errors: ErrorRecord[] = [];
  const timings: Record<string, number> = {};
  const mark = (label: string, since: number) => {
    timings[label] = Date.now() - since;
  };
  const recordError = (where: string, error: unknown) => {
    const entry = {
      stage: where,
      code: errorCode(error),
      message: errorText(error),
    };
    if (errors.length < 20) errors.push(entry);
    console.error(
      `[railway-acceptance] ${where}: ${entry.code ? `${entry.code} ` : ""}${entry.message}`
    );
  };
  const mysqlUnavailable = (where: string, error: unknown) => {
    adminLost = true;
    failures.add("mysql_unavailable");
    recordError(where, error);
  };
  // Registered before the first query on every admin connection: mysql2
  // raises a dead connection (server shutdown, connection lost) as an 'error'
  // event, which must be a recorded failure, never an uncaught exception.
  const watchAdmin = (connection: Connection) => {
    connection.on("error", (error: unknown) => {
      if (connection === admin && !adminLost)
        mysqlUnavailable("mysql.connection", error);
    });
  };

  const stages = async (): Promise<void> => {
    config = readConfig();
    const {
      adminUrl,
      databaseName,
      applicationDatabase,
      redisUrl,
      databaseIndex,
      targetUrl,
      webBase,
    } = config;
    console.info(
      `[railway-acceptance] mysql ${describe(adminUrl)} database=${databaseName}; redis ${describe(redisUrl)} db=${databaseIndex}`
    );
    if (!webBase) {
      loginGate = {
        status: "skipped",
        reason: "ACCEPTANCE_WEB_BASE_URL is not set",
      };
      console.error(
        "[railway-acceptance] ACCEPTANCE_WEB_BASE_URL is not set: the registered-user login journey is a required gate, so this run will not be accepted"
      );
    }

    stage = "mysql.connect";
    const connected = await connectMysql(adminUrl, "acceptance", watchAdmin);
    mysqlReadiness = connected.readiness;
    if (!connected.connection) throw connected.error;
    admin = connected.connection;

    stage = "redis.connect";
    redis = new Redis(redisUrl.toString(), {
      lazyConnect: true,
      maxRetriesPerRequest: 2,
      connectTimeout: 15_000,
    });
    redis.on("error", (error: unknown) => {
      if (redisErrorSeen) return;
      redisErrorSeen = true;
      recordError("redis.connection", error);
    });
    await redis.connect();

    stage = "mysql.diagnose";
    const mysqlFacts = await diagnoseMysql(admin, adminUrl);
    stage = "redis.diagnose";
    const redisFacts = await diagnoseRedis(redis, redisUrl, databaseIndex);
    diagnosis = { mysql: mysqlFacts, redis: redisFacts };
    console.info(
      `[railway-acceptance] mysql ${diagnosis.mysql.version} (${diagnosis.mysql.latencyMs}ms), redis ${diagnosis.redis.version} (${diagnosis.redis.latencyMs}ms)`
    );

    if (webBase) {
      stage = "web";
      // This one-shot and the web replica roll out from the same commit at
      // the same time. Give the replica a bounded window to answer liveness
      // before its probes and the login journey are judged; an unreachable
      // web is still reported as such and still fails the run below.
      const waitStarted = Date.now();
      webWait = await waitForWeb(webBase);
      mark("webWaitMs", waitStarted);
      console.info(
        `[railway-acceptance] web ${webWait.reachable ? "reachable" : "unreachable"} after ${webWait.attempts} attempt(s) in ${webWait.waitedMs}ms${webWait.lastError ? `: ${redact(webWait.lastError)}` : ""}`
      );
      web = await probeWeb(webBase);
      const since = Date.now();
      try {
        login = await probeLogin(webBase, admin, applicationDatabase);
      } catch (error) {
        login = {
          passed: false,
          registerStatus: null,
          loginStatus: null,
          sessionIssued: false,
          sessionAccepted: false,
          logoutStatus: null,
          cleanup: "not attempted",
          latencyMs: Date.now() - since,
          error: errorText(error),
        };
        console.error(
          `[railway-acceptance] login journey could not run: ${login.error}`
        );
      }
      mark("loginJourneyMs", since);
      // The deployed web must complete a registered-user login against the
      // deployed auth service; a refused handshake is a staging failure.
      loginGate = login.passed
        ? { status: "passed", reason: null }
        : {
            status: "failed",
            reason: redact(login.error ?? "the login journey did not pass"),
          };
    }

    // Only this index is ever flushed, and index 0 was refused above.
    stage = "redis.flush";
    await redis.flushdb();

    // From here on the disposable database may exist, so cleanup owes a DROP.
    // The identifier passed the strict regex, so interpolation is safe.
    stage = "mysql.create";
    // A statement that timed out earlier (the login journey's cleanup) still
    // holds the admin connection; nothing was created, so nothing is owed.
    if (stalledConnections.has(admin))
      throw Object.assign(
        new Error("admin connection is held by an earlier timed-out statement"),
        { code: "PROTOCOL_SEQUENCE_TIMEOUT" }
      );
    databaseCreated = true;
    // Bounded, so a stalled DROP or CREATE ends as a named mysql_unavailable
    // failure instead of holding the run open.
    await boundedQuery(admin, `DROP DATABASE IF EXISTS \`${databaseName}\``);
    await boundedQuery(
      admin,
      `CREATE DATABASE \`${databaseName}\` CHARACTER SET ${ACCEPTANCE_DATABASE_CHARSET} COLLATE ${ACCEPTANCE_DATABASE_COLLATION}`
    );

    // The application logs every pool checkout at DEBUG; at that volume the
    // platform's log shipper drops thousands of lines, and the assertion that
    // failed is the first casualty. Warnings and errors are what a report needs.
    const migrateEnv = migrationChildEnv(targetUrl.toString());
    stage = "migrate";
    let since = Date.now();
    const migrated = await run(
      "apply migration journal",
      ["--import", "tsx", "scripts/db/migrate.ts", "migrate"],
      migrateEnv
    );
    mark("migrateMs", since);
    if (migrated !== 0) {
      console.error(
        "[railway-acceptance] migration failed; acceptance skipped"
      );
      failures.add("migration_failed");
      return;
    }
    stage = "verify";
    since = Date.now();
    const verified = await run(
      "verify journal matches declared schema",
      ["--import", "tsx", "scripts/db/migrate.ts", "verify"],
      migrateEnv
    );
    mark("verifyMs", since);
    if (verified !== 0) {
      console.error(
        "[railway-acceptance] schema verification failed; acceptance skipped"
      );
      failures.add("schema_verification_failed");
      return;
    }

    stage = "acceptance";
    const reportPath = join(
      await mkdtemp(join(tmpdir(), "railway-acceptance-")),
      "acceptance.json"
    );
    since = Date.now();
    // Exactly the variables CI passes, nothing from this process.
    suiteExit = await run(
      "run live acceptance suite",
      [
        "--import",
        "tsx",
        "scripts/verify-transaction-boundaries.ts",
        reportPath,
      ],
      {
        NODE_ENV: "test",
        LOG_LEVEL: "warn",
        AIS_DISPOSABLE_DATABASE: "true",
        DATABASE_URL: targetUrl.toString(),
        REDIS_URL: redisUrl.toString(),
        JWT_SECRET: randomBytes(32).toString("hex"),
      }
    );
    mark("acceptanceMs", since);
    try {
      report = parseReport(await readFile(reportPath, "utf8"));
    } catch {
      report = null;
    }
    // The exit code alone is not the verdict: a suite that exits 0 must also
    // leave a complete report with its counts.
    if (!report) {
      console.error("[railway-acceptance] acceptance produced no report");
      failures.add("acceptance_report_missing");
    } else if (!reportComplete(report)) {
      console.error(
        "[railway-acceptance] acceptance report is incomplete: completed, passed or skipped is missing or not a pass"
      );
      failures.add("acceptance_report_invalid");
    }
    if (suiteExit !== 0) failures.add("acceptance_failed");
  };

  /** Drops the disposable database. This is also what tells a MySQL outage
   * apart from a failing step: every child runs after the database was
   * created, and a restart under the run leaves the admin connection dead, so
   * this DROP fails as unavailable and the run is named `mysql_unavailable`.
   * The run has then already failed; one bounded reconnection keeps the
   * database from being left behind. */
  const dropDisposable = async (databaseName: string, adminUrl: URL) => {
    const sql = `DROP DATABASE IF EXISTS \`${databaseName}\``;
    if (admin && !adminLost) {
      try {
        await boundedQuery(admin, sql);
        console.info(`[railway-acceptance] dropped ${databaseName}`);
        return "dropped" as const;
      } catch (error) {
        if (!isMysqlUnavailable(error)) {
          recordError("cleanup.mysql", error);
          return "failed" as const;
        }
        mysqlUnavailable("cleanup.mysql", error);
      }
    }
    console.error(
      `[railway-acceptance] admin connection lost; reconnecting once to drop ${databaseName}`
    );
    const retry = await connectMysql(adminUrl, "cleanup", connection => {
      connection.on("error", (error: unknown) =>
        recordError("cleanup.mysql.connection", error)
      );
    });
    if (!retry.connection) {
      recordError("cleanup.mysql", retry.error);
      return "failed" as const;
    }
    let failed = false;
    try {
      await boundedQuery(retry.connection, sql);
      console.info(`[railway-acceptance] dropped ${databaseName}`);
      return "dropped" as const;
    } catch (error) {
      failed = true;
      recordError("cleanup.mysql", error);
      return "failed" as const;
    } finally {
      // After a failed or timed-out DROP, end() can wait forever.
      if (failed) closeHard(retry.connection);
      else
        await retry.connection.end().catch(() => closeHard(retry.connection));
    }
  };

  try {
    await stages();
  } catch (error) {
    // Name the cause by the stage that threw. Socket codes such as
    // ECONNREFUSED mean "MySQL is unavailable" only in a MySQL stage.
    const cache = redis as Redis | null;
    if (stage === "configuration") {
      failures.add("configuration_invalid");
      recordError(stage, error);
    } else if (
      stage.startsWith("mysql") &&
      (adminLost || isMysqlUnavailable(error))
    )
      mysqlUnavailable(stage, error);
    else {
      failures.add(
        stage.startsWith("mysql")
          ? "mysql_error"
          : stage.startsWith("redis")
            ? cache?.status === "ready"
              ? "redis_error"
              : "redis_unavailable"
            : "runner_error"
      );
      recordError(stage, error);
    }
  } finally {
    const settled = config as RunnerConfig | null;
    let mysqlCleanup: MysqlCleanup = "not_created";
    if (settled && databaseCreated)
      mysqlCleanup = await dropDisposable(
        settled.databaseName,
        settled.adminUrl
      );

    let redisCleanup: RedisCleanup = "not_used";
    const cache = redis as Redis | null;
    if (cache && cache.status !== "ready") {
      redisCleanup = "not_ready";
      console.error(
        `[railway-acceptance] Redis is ${cache.status}, not ready; the acceptance index was not flushed`
      );
    } else if (cache) {
      try {
        await cache.flushdb();
        redisCleanup = "flushed";
      } catch (error) {
        recordError("cleanup.redis", error);
        redisCleanup = "failed";
      }
    }
    const connection = admin as Connection | null;
    await Promise.allSettled([
      connection
        ? adminLost || stalledConnections.has(connection)
          ? Promise.resolve(closeHard(connection))
          : connection.end()
        : null,
      cache
        ? cache.status === "ready"
          ? cache.quit()
          : Promise.resolve(cache.disconnect())
        : null,
    ]);

    // The verdict. Exit 0 needs the suite to have passed and nothing else to
    // have gone wrong; a skipped gate or an unfinished cleanup is a failure.
    const gate = loginGate as GateRecord;
    if (gate.status === "skipped") failures.add("login_skipped");
    if (gate.status === "failed") failures.add("login_failed");
    if (mysqlCleanup === "failed") failures.add("mysql_cleanup_failed");
    if (redisCleanup === "not_ready") failures.add("redis_cleanup_not_ready");
    if (redisCleanup === "failed") failures.add("redis_cleanup_failed");
    const suite = suiteExit as number | null;
    if (suite === null && failures.size === 0) failures.add("runner_error");
    const named = FAILURE_CAUSES.filter(cause => failures.has(cause));
    exitCode = named.length === 0 && suite === 0 ? 0 : suite ? suite : 1;
    if (exitCode !== 0)
      console.error(`[railway-acceptance] not accepted: ${named.join(", ")}`);

    const accepted = report as AcceptanceReport | null;
    const summary = {
      runner: "railway-acceptance",
      source: process.env.RAILWAY_GIT_COMMIT_SHA ?? null,
      environment: process.env.RAILWAY_ENVIRONMENT_NAME ?? null,
      diagnosis,
      webWait,
      web,
      login,
      timings,
      acceptance: accepted && {
        completed: accepted.completed,
        passed: accepted.passed,
        skipped: accepted.skipped,
        failedCheck: accepted.failedCheck,
        database: accepted.database,
        cache: accepted.cache,
        providerCalls: accepted.providerCalls,
      },
      mysqlReadiness,
      gates: { login: gate },
      cleanup: { mysql: mysqlCleanup, redis: redisCleanup },
      cause: named[0] ?? null,
      failures: named,
      errors,
      exitCode,
    };
    announce(`RAILWAY_ACCEPTANCE_SUMMARY ${redactedJson(summary)}`);
    await sleep(LOG_FLUSH_MS);
  }
  return exitCode;
}

main().then(
  code => {
    process.exitCode = code;
  },
  async error => {
    // main() records its own failures and always prints a summary; reaching
    // this branch is a defect in the runner, and it must still be readable.
    announce(`[railway-acceptance] aborted: ${errorText(error)}`);
    announce(
      `RAILWAY_ACCEPTANCE_SUMMARY ${JSON.stringify({
        runner: "railway-acceptance",
        source: process.env.RAILWAY_GIT_COMMIT_SHA ?? null,
        environment: process.env.RAILWAY_ENVIRONMENT_NAME ?? null,
        cause: "runner_error",
        failures: ["runner_error"],
        exitCode: 1,
      })}`
    );
    await sleep(LOG_FLUSH_MS);
    process.exitCode = 1;
  }
);
