import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// External diagnostic only. This file never uses an inherited database URL.
const ROOT = resolve(process.cwd());
const SOURCE = resolve(ROOT, "scripts/ci/forensic-data-audit.ts");
const FINDING = "payment_history_duplicate_intent";
const hash = (value: string | Buffer) =>
  createHash("sha256").update(value).digest("hex");
type Rows = Array<Record<string, unknown>>;
type Connection = {
  query(sql: string, values?: unknown[]): Promise<[unknown, unknown]>;
  rollback(): Promise<void>;
  end(): Promise<void>;
};
type Status = "passed" | "failed" | "not_run";
type SafeError = {
  errno: number | null;
  sqlState: string | null;
  label: string;
};

type EngineIdentity = {
  status: "passed" | "failed";
  actual: { version: string | null; versionWithUpdate: string | null };
  expected: { mysql97Version: string; mysql97VersionWithUpdate: string };
  updateVariable: "present" | "not_exposed" | "invalid";
  reason: string;
};

// VERSION() omits MySQL's update component. Admission is pinned to the release
// observed in the failing CI cell; this does not attest to binary/image bytes.
export function inspectEngineIdentity(
  versionRaw: unknown,
  updateRowsRaw: unknown
): EngineIdentity {
  const versionMatch =
    typeof versionRaw === "string"
      ? /^((?:8\.0|9\.7)\.(?:0|[1-9]\d{0,3}))(-[A-Za-z0-9._]{1,64})?$/.exec(
          versionRaw
        )
      : null;
  const result: EngineIdentity = {
    status: "failed",
    actual: {
      version: versionMatch ? (versionRaw as string) : null,
      versionWithUpdate: null,
    },
    expected: { mysql97Version: "9.7.4", mysql97VersionWithUpdate: "9.7.4.1" },
    updateVariable: "invalid",
    reason: "INVALID_UPDATE_METADATA",
  };
  if (Array.isArray(updateRowsRaw) && updateRowsRaw.length === 0) {
    result.updateVariable = "not_exposed";
    if (versionMatch?.[1].startsWith("8.0.")) {
      result.status = "passed";
      result.reason = "UPDATE_VARIABLE_UNSUPPORTED_ON_8_0";
    } else {
      result.reason = versionMatch
        ? "UPDATE_RELEASE_REQUIRED"
        : "INVALID_COMPATIBILITY_VERSION";
    }
    return result;
  }
  if (!Array.isArray(updateRowsRaw) || updateRowsRaw.length !== 1)
    return result;
  const row = updateRowsRaw[0];
  if (row === null || typeof row !== "object" || Array.isArray(row))
    return result;
  const own = (name: string): unknown => {
    const descriptor = Object.getOwnPropertyDescriptor(row, name);
    return descriptor && "value" in descriptor ? descriptor.value : undefined;
  };
  if (own("Variable_name") !== "version_with_update") return result;
  const updateRaw = own("Value");
  const updateMatch =
    typeof updateRaw === "string"
      ? /^((?:8\.0|9\.7)\.(?:0|[1-9]\d{0,3}))\.(0|[1-9]\d{0,3})(-[A-Za-z0-9._]{1,64})?$/.exec(
          updateRaw
        )
      : null;
  if (!updateMatch) return result;
  result.actual.versionWithUpdate = updateRaw as string;
  result.updateVariable = "present";
  if (!versionMatch) {
    result.reason = "INVALID_COMPATIBILITY_VERSION";
  } else if (versionRaw !== updateMatch[1] + (updateMatch[3] ?? "")) {
    result.reason = "COMPATIBILITY_VERSION_MISMATCH";
  } else if (versionMatch[1].startsWith("8.0.")) {
    result.status = "passed";
    result.reason = "COMPATIBLE_8_0_RELEASE";
  } else if (
    versionRaw !== result.expected.mysql97Version ||
    updateRaw !== result.expected.mysql97VersionWithUpdate
  ) {
    result.reason = "UPDATE_RELEASE_MISMATCH";
  } else {
    result.status = "passed";
    result.reason = "EXACT_9_7_RELEASE_MATCH";
  }
  return result;
}

// Only own numeric/SQLSTATE data properties are read. Driver text is never used.
export function safeError(error: unknown): SafeError {
  const own = (key: string): unknown => {
    if (error === null || typeof error !== "object") return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(error, key);
    return descriptor && "value" in descriptor ? descriptor.value : undefined;
  };
  const rawErrno = own("errno");
  const rawState = own("sqlState");
  const errno =
    typeof rawErrno === "number" &&
    Number.isSafeInteger(rawErrno) &&
    rawErrno > 0 &&
    rawErrno <= 65535
      ? rawErrno
      : null;
  const sqlState =
    typeof rawState === "string" && /^[0-9A-Z]{5}$/.test(rawState)
      ? rawState
      : null;
  const labels: Record<number, string> = {
    1055: "ER_WRONG_FIELD_WITH_GROUP",
    1140: "ER_MIX_OF_GROUP_FUNC_AND_FIELDS",
    1305: "ER_SP_DOES_NOT_EXIST",
    1792: "ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION",
  };
  return {
    errno,
    sqlState,
    label:
      errno === null
        ? "NON_MYSQL_OR_UNCLASSIFIED"
        : (labels[errno] ?? "MYSQL_ERROR"),
  };
}

function invariant(condition: unknown): asserts condition {
  if (!condition) throw new Error("DIAGNOSTIC_CONTRACT_FAILED");
}
function rowArray(value: unknown): Rows {
  invariant(Array.isArray(value));
  invariant(
    value.every(
      row => row !== null && typeof row === "object" && !Array.isArray(row)
    )
  );
  return value as Rows;
}
function shape(value: unknown) {
  if (value === null) return { type: "null" };
  if (Buffer.isBuffer(value)) return { type: "buffer", length: value.length };
  if (typeof value === "string")
    return { type: "string", length: value.length };
  return { type: typeof value };
}
function shapes(values: unknown[]) {
  const counts: Record<string, number> = {};
  for (const value of values) {
    const key = JSON.stringify(shape(value));
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}
function decodeIdentifier(value: unknown): string | number {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
    return value;
  if (typeof value === "string" && /^[a-f0-9]{64}$/.test(value)) return value;
  throw new Error("INVALID_RECORD_IDENTIFIER");
}

type Stage = { status: Status; error?: SafeError; [key: string]: unknown };
type Attempt = {
  kind: "count" | "sample";
  sampleLimit: number | null;
  statementSha256: string;
  transaction: Stage;
  query: Stage;
  decode: Stage;
  checks: Stage;
  rollback: Stage;
  status: "passed" | "failed";
};

async function statement(
  connection: Connection,
  sourceSql: string,
  kind: "count" | "sample",
  expected: string[],
  limit = 50
): Promise<Attempt> {
  invariant(Number.isSafeInteger(limit) && limit >= 1 && limit <= 200);
  // Exact runtime wrappers from inspectForensicData, executed independently.
  const sql =
    kind === "count"
      ? `SELECT /*+ MAX_EXECUTION_TIME(5000) */ COUNT(*) AS total FROM (${sourceSql}) findings`
      : `SELECT /*+ MAX_EXECUTION_TIME(5000) */ recordId FROM (${sourceSql}) findings ORDER BY recordId LIMIT ${limit}`;
  const result: Attempt = {
    kind,
    sampleLimit: kind === "sample" ? limit : null,
    statementSha256: hash(sql),
    transaction: { status: "not_run" },
    query: { status: "not_run" },
    decode: { status: "not_run" },
    checks: { status: "not_run" },
    rollback: { status: "not_run" },
    status: "failed",
  };
  try {
    try {
      await connection.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
      await connection.query("START TRANSACTION READ ONLY");
      result.transaction = {
        status: "passed",
        isolation: "repeatable-read",
        readOnlyRequested: true,
      };
    } catch (error) {
      result.transaction = { status: "failed", error: safeError(error) };
    }
    if (result.transaction.status === "passed") {
      let rawRows: unknown;
      try {
        [rawRows] = await connection.query(sql);
        result.query = { status: "passed" };
      } catch (error) {
        result.query = { status: "failed", error: safeError(error) };
      }
      if (result.query.status === "passed") {
        try {
          const rows = rowArray(rawRows);
          if (kind === "count") {
            result.decode.fieldShapes = shapes(rows.map(row => row.total));
            invariant(rows.length === 1);
            const total = Number(rows[0].total);
            invariant(Number.isSafeInteger(total) && total >= 0);
            result.decode = { ...result.decode, status: "passed", total };
            const matches = total === expected.length;
            result.checks = {
              status: matches ? "passed" : "failed",
              expectedGroups: expected.length,
              groupCountMatches: matches,
            };
          } else {
            result.decode.fieldShapes = shapes(rows.map(row => row.recordId));
            const ids = rows.map(row => decodeIdentifier(row.recordId));
            result.decode = {
              ...result.decode,
              status: "passed",
              returnedRows: ids.length,
            };
            const expectedSample = [...expected].sort().slice(0, limit);
            const hashedOnly = ids.every(
              id => typeof id === "string" && /^[a-f0-9]{64}$/.test(id)
            );
            const bounded = ids.length <= limit;
            const matches =
              JSON.stringify(ids) === JSON.stringify(expectedSample);
            result.checks = {
              status: hashedOnly && bounded && matches ? "passed" : "failed",
              hashedOnly,
              bounded,
              orderedExpectedSampleMatches: matches,
              expectedRows: expectedSample.length,
              truncated: expected.length > ids.length,
              sampleSha256: hash(JSON.stringify(ids)),
            };
          }
        } catch (error) {
          result.decode = {
            ...result.decode,
            status: "failed",
            error: safeError(error),
          };
        }
      }
    }
  } finally {
    try {
      await connection.rollback();
      result.rollback = { status: "passed" };
    } catch (error) {
      result.rollback = { status: "failed", error: safeError(error) };
    }
  }
  result.status = [
    result.transaction,
    result.query,
    result.decode,
    result.checks,
    result.rollback,
  ].every(stage => stage.status === "passed")
    ? "passed"
    : "failed";
  return result;
}

async function fingerprint(connection: Connection) {
  const [raw] = await connection.query(
    "SELECT id, stripePaymentIntentId FROM payments ORDER BY id"
  );
  const rows = rowArray(raw);
  // These synthetic rows are consumed only in memory, never persisted or logged.
  return { rows: rows.length, sha256: hash(JSON.stringify(rows)) };
}

async function readOnlyProbe(connection: Connection) {
  const result: {
    status: "passed" | "failed";
    rejection?: SafeError;
    error?: SafeError;
    rollback: Stage;
  } = {
    status: "failed",
    rollback: { status: "not_run" },
  };
  try {
    await connection.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    await connection.query("START TRANSACTION READ ONLY");
    try {
      await connection.query(
        "UPDATE payments SET stripePaymentIntentId = 'synthetic_write_probe' ORDER BY id LIMIT 1"
      );
    } catch (error) {
      result.rejection = safeError(error);
      result.status =
        result.rejection.errno === 1792 && result.rejection.sqlState === "25006"
          ? "passed"
          : "failed";
    }
  } catch (error) {
    result.error = safeError(error);
  } finally {
    try {
      await connection.rollback();
      result.rollback = { status: "passed" };
    } catch (error) {
      result.rollback = { status: "failed", error: safeError(error) };
      result.status = "failed";
    }
  }
  return result;
}

function argumentsForRun() {
  const parsed = new Map<string, string>();
  for (const arg of process.argv.slice(2)) {
    const match = /^--(socket|port|output|credentials-file)=(.+)$/.exec(arg);
    invariant(match && !parsed.has(match[1]));
    parsed.set(match[1], match[2]);
  }
  const socket = parsed.get("socket");
  const portText = parsed.get("port");
  const output = parsed.get("output");
  const credentials = parsed.get("credentials-file");
  invariant(Boolean(socket) !== Boolean(portText));
  invariant(output && isAbsolute(output));
  invariant(credentials && isAbsolute(credentials));
  if (socket) invariant(isAbsolute(socket));
  let port: number | undefined;
  if (portText) {
    invariant(/^[0-9]{1,5}$/.test(portText));
    port = Number(portText);
    invariant(port >= 1 && port <= 65535);
  }
  return { socket, port, output, credentials };
}

async function main() {
  const args = argumentsForRun();
  const report: Record<string, any> = {
    schemaVersion: 1,
    diagnostic: "AIS407_DUPLICATE_QUERY_REPRODUCTION",
    observedAt: new Date().toISOString(),
    status: "blocked",
    scope: "owned synthetic database only",
    finding: FINDING,
    fixtures: [],
    cleanup: { status: "not_run" },
  };
  let connection: Connection | undefined;
  let created = false;
  const database = `ais_query407_${randomBytes(12).toString("hex")}`;
  try {
    const credentialStat = await stat(args.credentials);
    invariant(credentialStat.isFile() && (credentialStat.mode & 0o077) === 0);
    const credentials = JSON.parse(await readFile(args.credentials, "utf8"));
    invariant(credentials && typeof credentials.password === "string");
    if (args.socket) invariant((await stat(args.socket)).isSocket());
    const sourceBytes = await readFile(SOURCE);
    const source = await import(pathToFileURL(SOURCE).href);
    const finding = source.forensicFindings.find(
      (row: { id: string }) => row.id === FINDING
    );
    invariant(
      finding &&
        typeof finding.sql === "string" &&
        /^SELECT\s/i.test(finding.sql) &&
        !finding.sql.includes(";")
    );
    const sourceHead = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    invariant(/^[a-f0-9]{40}$/.test(sourceHead));
    report.source = {
      head: sourceHead,
      file: "scripts/ci/forensic-data-audit.ts",
      fileSha256: hash(sourceBytes),
      sqlSha256: hash(finding.sql),
      harnessSha256: hash(await readFile(fileURLToPath(import.meta.url))),
    };
    const requireFromSource = createRequire(SOURCE);
    const mysql = requireFromSource("mysql2/promise");
    connection = await mysql.createConnection({
      ...(args.socket
        ? { socketPath: args.socket }
        : { host: "127.0.0.1", port: args.port }),
      user: "root",
      password: credentials.password,
      multipleStatements: false,
      connectTimeout: 10000,
      timezone: "Z",
    });
    invariant(connection);
    const [metadataRaw] = await connection.query(
      "SELECT VERSION() AS version, @@SESSION.sql_mode AS sqlMode, @@collation_connection AS connectionCollation"
    );
    const metadata = rowArray(metadataRaw)[0];
    // SHOW returns an empty result on 8.0, where this variable is unsupported.
    const [updateRowsRaw] = await connection.query(
      "SHOW GLOBAL VARIABLES WHERE Variable_name = 'version_with_update'"
    );
    const identity = inspectEngineIdentity(metadata.version, updateRowsRaw);
    report.engine = { identity };
    // Fail before CREATE DATABASE; retain the sanitized actual/expected identity.
    invariant(identity.status === "passed");
    const version = identity.actual.version!.split("-")[0];
    invariant(typeof metadata.sqlMode === "string");
    const sqlMode = metadata.sqlMode.split(",");
    invariant(
      sqlMode.every((mode: string) => /^[A-Z][A-Z0-9_]{0,63}$/.test(mode))
    );
    invariant(
      sqlMode.includes("ONLY_FULL_GROUP_BY") &&
        sqlMode.includes("STRICT_TRANS_TABLES")
    );
    invariant(
      typeof metadata.connectionCollation === "string" &&
        /^[a-z0-9_]{1,80}$/.test(metadata.connectionCollation)
    );
    report.engine = {
      version,
      identity,
      sqlMode,
      connectionCollation: metadata.connectionCollation,
    };
    // CREATE without IF NOT EXISTS ensures an existing schema can never be adopted.
    await connection.query(`CREATE DATABASE \`${database}\``);
    created = true;
    await connection.query(`USE \`${database}\``);
    await connection.query(
      "CREATE TABLE payments (id INT NOT NULL AUTO_INCREMENT PRIMARY KEY, stripePaymentIntentId VARCHAR(255) NULL, INDEX intent_index (stripePaymentIntentId)) ENGINE=InnoDB"
    );
    const [columnRaw] = await connection.query(
      "SELECT COLLATION_NAME AS collationName FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'payments' AND COLUMN_NAME = 'stripePaymentIntentId'"
    );
    const columnCollation = rowArray(columnRaw)[0]?.collationName;
    invariant(
      typeof columnCollation === "string" &&
        /^[a-z0-9_]{1,80}$/.test(columnCollation)
    );
    report.engine.columnCollation = columnCollation;
    const manyKeys = Array.from(
      { length: 211 },
      (_, index) => `pi_synthetic_many_${String(index).padStart(4, "0")}`
    );
    const fixtures = [
      {
        name: "empty",
        values: [] as Array<string | null>,
        duplicated: [] as string[],
        limits: [50],
      },
      {
        name: "unique_and_null",
        values: ["pi_synthetic_unique_a", "pi_synthetic_unique_b", null, null],
        duplicated: [],
        limits: [50],
      },
      {
        name: "two_groups_of_two_and_three",
        values: [
          "pi_synthetic_a",
          "pi_synthetic_a",
          "pi_synthetic_b",
          "pi_synthetic_b",
          "pi_synthetic_b",
          null,
          null,
          "pi_synthetic_single",
        ],
        duplicated: ["pi_synthetic_a", "pi_synthetic_b"],
        limits: [1, 50],
      },
      {
        name: "above_maximum_sample",
        values: [
          ...manyKeys.flatMap((key, index) =>
            Array.from({ length: (index % 2) + 2 }, () => key)
          ),
          null,
          null,
          "pi_synthetic_single",
        ],
        duplicated: manyKeys,
        limits: [1, 50, 200],
      },
    ];
    for (const fixture of fixtures) {
      const result: Record<string, any> = {
        name: fixture.name,
        inputRows: fixture.values.length,
        expectedGroups: fixture.duplicated.length,
        status: "failed",
        attempts: [],
      };
      report.fixtures.push(result);
      try {
        await connection.query("DELETE FROM payments");
        if (fixture.values.length)
          await connection.query(
            `INSERT INTO payments (stripePaymentIntentId) VALUES ${fixture.values.map(() => "(?)").join(",")}`,
            fixture.values
          );
        result.before = await fingerprint(connection);
        const expected = fixture.duplicated.map(hash);
        result.attempts.push(
          await statement(connection, finding.sql, "count", expected)
        );
        // This runs even when the count wrapper was rejected or could not decode.
        for (const limit of fixture.limits)
          result.attempts.push(
            await statement(connection, finding.sql, "sample", expected, limit)
          );
        result.after = await fingerprint(connection);
        result.unchanged =
          JSON.stringify(result.before) === JSON.stringify(result.after);
        result.status =
          result.unchanged &&
          result.attempts.every(
            (attempt: Attempt) => attempt.status === "passed"
          )
            ? "passed"
            : "failed";
      } catch (error) {
        result.setupOrIntegrityError = safeError(error);
      }
    }
    const beforeProbe = await fingerprint(connection);
    report.readOnlyProbe = await readOnlyProbe(connection);
    report.readOnlyProbe.dataUnchanged =
      JSON.stringify(beforeProbe) ===
      JSON.stringify(await fingerprint(connection));
    const [finalModeRaw] = await connection.query(
      "SELECT @@SESSION.sql_mode AS sqlMode"
    );
    report.strictModeUnchanged =
      rowArray(finalModeRaw)[0]?.sqlMode === metadata.sqlMode;
    report.sourceUnchanged =
      hash(await readFile(SOURCE)) === report.source.fileSha256;
    report.status =
      report.fixtures.every(
        (fixture: { status: string }) => fixture.status === "passed"
      ) &&
      report.readOnlyProbe.status === "passed" &&
      report.readOnlyProbe.dataUnchanged &&
      report.strictModeUnchanged &&
      report.sourceUnchanged
        ? "passed"
        : "failed";
  } catch (error) {
    report.failure = safeError(error);
  } finally {
    if (connection && created) {
      try {
        await connection.rollback();
        await connection.query(`DROP DATABASE \`${database}\``);
        report.cleanup = { status: "passed" };
      } catch (error) {
        report.cleanup = { status: "failed", error: safeError(error) };
        report.status = "failed";
      }
    }
    if (connection) {
      try {
        await connection.end();
      } catch (error) {
        report.disconnect = { status: "failed", error: safeError(error) };
        report.status = "failed";
      }
    }
    await mkdir(dirname(args.output), { recursive: true });
    // Retain previous receipts rather than overwrite a failed attempt.
    await writeFile(args.output, JSON.stringify(report, null, 2) + "\n", {
      mode: 0o600,
      flag: "wx",
    });
    console.info(
      JSON.stringify({
        status: report.status,
        engine: report.engine?.version ?? null,
        fixtures: report.fixtures.map(
          (fixture: { name: string; status: string }) => ({
            name: fixture.name,
            status: fixture.status,
          })
        ),
        cleanup: report.cleanup.status,
      })
    );
    process.exitCode = report.status === "passed" ? 0 : 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  main().catch(error => {
    console.error(
      JSON.stringify({
        status: "blocked",
        stage: "invocation_or_receipt_write",
        error: safeError(error),
      })
    );
    process.exitCode = 1;
  });
}
