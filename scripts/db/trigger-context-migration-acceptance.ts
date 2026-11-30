// Run only against a disposable local MySQL. Creates and drops its own schema.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createConnection, type RowDataPacket } from "mysql2/promise";
import { runMigration } from "./migrate";
import {
  appliedMigrationCount,
  readDatabaseContract,
  readHistory,
} from "./schema-contract";
import { readTriggerExecutionContexts } from "./trigger-execution-context";

const url = process.env.AIS_REVIEW_DATABASE_URL;
if (
  !url ||
  process.env.AIS_DISPOSABLE_DATABASE !== "true" ||
  process.env.NODE_ENV !== "test"
)
  throw new Error("Requires explicit disposable test MySQL");
const target = new URL(url);
if (
  target.protocol !== "mysql:" ||
  !["127.0.0.1", "localhost", "[::1]"].includes(target.hostname)
)
  throw new Error("Only loopback MySQL is accepted");
if (!process.argv[2])
  throw new Error(
    "Usage: trigger-context-migration-acceptance.ts evidence.json"
  );
const output = resolve(process.argv[2]);
const directory = mkdtempSync(join(tmpdir(), "ais-trigger-policy-"));
const database = `ais_trigger_migration_${randomBytes(6).toString("hex")}`;
const admin = await createConnection(url);
const oldPolicy = process.env.AIS_TRIGGER_POLICY_FILE;
let connection: Awaited<ReturnType<typeof createConnection>> | undefined;
const report = {
  startedAt: new Date().toISOString(),
  sourceCommit: execFileSync("git", ["rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim(),
  sourceTree: execFileSync("git", ["rev-parse", "HEAD^{tree}"], {
    encoding: "utf8",
  }).trim(),
  testedFiles: Object.fromEntries(
    [
      "scripts/db/trigger-context-migration-acceptance.ts",
      "scripts/db/trigger-contract.ts",
      "scripts/db/schema-contract.ts",
      "scripts/db/trigger-execution-context.ts",
      "scripts/db/migrate.ts",
    ].map(path => [
      path,
      createHash("sha256").update(readFileSync(path)).digest("hex"),
    ])
  ),
  passed: false,
  checks: [] as string[],
  serverVersion: "",
  migrations: 0,
  tables: 0,
  triggers: 0,
  productionAccess: false,
};
const pass = (message: string) => {
  report.checks.push(message);
  console.info(`PASS ${message}`);
};
try {
  await admin.query(
    `CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`
  );
  target.pathname = `/${database}`;
  connection = await createConnection(target.href);
  const [version] = await connection.query<RowDataPacket[]>(
    "SELECT VERSION() AS version"
  );
  report.serverVersion = version[0].version;
  const history = readHistory();
  const latest = history.at(-1);
  if (!latest) throw new Error("MIGRATION_HISTORY_EMPTY");
  const names = Object.keys(latest.snapshot.triggers ?? {});
  // Fixture expectations are selected in advance, not copied from inspected rows.
  // The local launch owns this deliberately chosen account and MySQL default mode.
  const expectedContext = {
    sqlMode:
      "ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION,IGNORE_SPACE",
    definer: "ais_lab_admin@127.0.0.1",
    characterSetClient: "utf8mb4",
    collationConnection: "utf8mb4_unicode_ci",
    databaseCollation: "utf8mb4_0900_ai_ci",
  };
  const policy = {
    version: 1,
    triggers: Object.fromEntries(names.map(name => [name, expectedContext])),
  };
  const policyPath = join(directory, "approved-lab-policy.json");
  const before = async () => {
    assert.ok(connection);
    const [journal] = await connection.query<RowDataPacket[]>(
      "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='__drizzle_migrations'"
    );
    return JSON.stringify({
      schema: await readDatabaseContract(connection),
      context: await readTriggerExecutionContexts(connection),
      journal,
    });
  };
  const unchangedRefusal = async (
    command: "migrate" | "preflight" | "verify" | "baseline",
    reason: RegExp
  ) => {
    const fingerprint = await before();
    await assert.rejects(runMigration(command, target.href), reason);
    assert.equal(
      await before(),
      fingerprint,
      "refusal changed schema, context or journal presence"
    );
  };
  delete process.env.AIS_TRIGGER_POLICY_FILE;
  await unchangedRefusal("migrate", /TRIGGER_EXECUTION_POLICY_REQUIRED/);
  pass("missing policy rejects fresh migration before any DDL or journal");
  process.env.AIS_TRIGGER_POLICY_FILE = policyPath;
  writeFileSync(
    policyPath,
    JSON.stringify({
      ...policy,
      triggers: Object.fromEntries(
        names.map(name => [name, { ...expectedContext, sqlMode: "" }])
      ),
    })
  );
  await unchangedRefusal("migrate", /TRIGGER_CREATION_CONTEXT_MISMATCH/);
  pass("mismatched creation mode rejects before first migration DDL");
  writeFileSync(policyPath, JSON.stringify(policy));
  await runMigration("migrate", target.href);
  report.migrations = await appliedMigrationCount(connection, history);
  report.tables = Object.keys(await readDatabaseContract(connection)).length;
  report.triggers = Object.keys(
    await readTriggerExecutionContexts(connection)
  ).length;
  assert.equal(report.migrations, history.length);
  assert.equal(report.triggers, names.length);
  pass(
    "complete immutable migration replay verifies structural and execution context"
  );
  const original = await before();
  await runMigration("verify", target.href);
  await runMigration("migrate", target.href);
  assert.equal(await before(), original);
  pass("verify and no-op migrate preserve approved schema/context");
  const statement = readFileSync(
    "drizzle/0058_supplier_finance_control.sql",
    "utf8"
  )
    .split("--> statement-breakpoint")
    .map(sql => sql.trim())
    .find(sql => sql.startsWith("CREATE TRIGGER supplier_finance_no_update "));
  assert.ok(statement);
  await connection.query("DROP TRIGGER supplier_finance_no_update");
  await connection.query("SET SESSION sql_mode = ''");
  await connection.query(statement);
  await connection.query("SET SESSION sql_mode = ?", [expectedContext.sqlMode]);
  for (const command of ["preflight", "verify", "migrate"] as const) {
    await unchangedRefusal(
      command,
      /TRIGGER_EXECUTION_CONTEXT_DRIFT[\s\S]*sqlMode/
    );
    pass(`${command} rejects same-body stored SQL_MODE drift without DDL`);
  }
  await connection.query("DROP TABLE __drizzle_migrations");
  await unchangedRefusal(
    "baseline",
    /TRIGGER_EXECUTION_CONTEXT_DRIFT[\s\S]*sqlMode/
  );
  pass("baseline rejects context drift before journal creation");
  await connection.query("DROP TRIGGER supplier_finance_no_update");
  await connection.query(statement);
  await runMigration("baseline", target.href);
  await runMigration("verify", target.href);
  assert.equal(
    await appliedMigrationCount(connection, history),
    history.length
  );
  pass("approved context restores adoption and verification");
  report.passed = true;
} finally {
  if (oldPolicy === undefined) delete process.env.AIS_TRIGGER_POLICY_FILE;
  else process.env.AIS_TRIGGER_POLICY_FILE = oldPolicy;
  await connection?.end();
  await admin.query(`DROP DATABASE IF EXISTS \`${database}\``);
  await admin.end();
  rmSync(directory, { recursive: true, force: true });
  writeFileSync(
    output,
    JSON.stringify({ ...report, endedAt: new Date().toISOString() }, null, 2) +
      "\n"
  );
}
