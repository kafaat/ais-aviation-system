// Native MySQL probes. All DDL and DML are restricted to new random schemas and
// accounts on an explicitly disposable loopback server. Never use production.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  createConnection,
  type Connection,
  type RowDataPacket,
} from "mysql2/promise";
import {
  differences,
  quoteIdentifier,
  readDatabaseContract,
} from "./schema-contract";
import { applyTriggerDDL, type Trigger } from "./trigger-contract";
import {
  assertTriggerExecutionContext,
  readTriggerExecutionContexts,
  type TriggerExecutionPolicy,
} from "./trigger-execution-context";

assert.equal(process.env.NODE_ENV, "test", "NODE_ENV=test is required");
assert.equal(
  process.env.AIS_DISPOSABLE_DATABASE,
  "true",
  "AIS_DISPOSABLE_DATABASE=true is required"
);
assert.ok(
  process.env.AIS_REVIEW_DATABASE_URL,
  "AIS_REVIEW_DATABASE_URL is required"
);
const target = new URL(process.env.AIS_REVIEW_DATABASE_URL);
assert.equal(target.protocol, "mysql:");
assert.ok(
  ["127.0.0.1", "[::1]"].includes(target.hostname),
  "Only literal loopback addresses are permitted"
);
assert.equal(target.search, "", "URL connection overrides are not permitted");
assert.equal(target.hash, "");
assert.ok(process.argv[2], "A JSON receipt output path is required");
const receiptPath = resolve(process.argv[2]);
const options = {
  host: target.hostname.replace(/^\[|\]$/g, ""),
  port: Number(target.port || "3306"),
  user: decodeURIComponent(target.username),
  password: decodeURIComponent(target.password),
  multipleStatements: false,
  dateStrings: true,
};
const prefix = `aisctx405_${randomBytes(5).toString("hex")}`;
const sourcePath = "drizzle/0058_supplier_finance_control.sql";
const sourceSql = readFileSync(sourcePath, "utf8");
const executionFiles = [
  "scripts/db/trigger-context-acceptance.ts",
  "scripts/db/trigger-execution-context.ts",
  "scripts/db/trigger-contract.ts",
  "scripts/db/schema-contract.ts",
  sourcePath,
];
const hashInputs = () =>
  Object.fromEntries(
    executionFiles.map(path => [
      path,
      createHash("sha256").update(readFileSync(path)).digest("hex"),
    ])
  );
const git = (...args: string[]) =>
  execFileSync("git", args, { encoding: "utf8" }).trim();
type SqlFailure = {
  code: string | null;
  errno: number | null;
  sqlState: string | null;
  message: string;
};
const failure = (error: unknown): SqlFailure => {
  const e = error as Partial<SqlFailure>;
  return {
    code: e?.code ?? null,
    errno: e?.errno ?? null,
    sqlState: e?.sqlState ?? null,
    message: error instanceof Error ? error.message : String(error),
  };
};
const report = {
  receiptVersion: 1,
  status: "RUNNING",
  startedAt: new Date().toISOString(),
  completedAt: null as string | null,
  scope:
    "Synthetic context probes and the six genuine 0058 financial triggers; no production or full application acceptance",
  source: {
    repository: "kafaat/ais-aviation-system",
    commit: git("rev-parse", "HEAD"),
    committedTree: git("rev-parse", "HEAD^{tree}"),
    executionFilesSha256: hashInputs(),
    legacyComparison:
      "Current structural contract projected onto the fields present in #405 by removing actionOrder only",
  },
  environment: {} as Record<string, unknown>,
  cases: [] as Array<{
    id: string;
    status: "PASS" | "FAIL";
    observations?: Record<string, unknown>;
    error?: SqlFailure;
  }>,
  cleanup: {
    databases: [] as string[],
    accounts: [] as string[],
    errors: [] as SqlFailure[],
  },
};
const admin = await createConnection(options);
const databases: string[] = [];
const accounts: Array<{ name: string; role: boolean }> = [];
const connections: Connection[] = [];
const account = (name: string, role = false) => {
  assert.match(name, /^[a-z0-9_]{1,32}$/);
  return `'${name}'@'${role ? "%" : "127.0.0.1"}'`;
};
async function newDatabase(label: string): Promise<Connection> {
  const database = `${prefix}_${label}`;
  await admin.query(
    `CREATE DATABASE ${quoteIdentifier(database)} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`
  );
  databases.push(database);
  const connection = await createConnection({ ...options, database });
  connections.push(connection);
  await connection.query("SET NAMES utf8mb4 COLLATE utf8mb4_0900_ai_ci");
  return connection;
}
async function newAccount(label: string, role = false) {
  const name = `${prefix}_${label}`;
  const password = randomBytes(20).toString("hex");
  await admin.query(
    role
      ? `CREATE ROLE ${account(name, true)}`
      : `CREATE USER ${account(name)} IDENTIFIED BY ?`,
    role ? [] : [password]
  );
  accounts.push({ name, role });
  return { name, password };
}
async function scalar(connection: Connection, sql: string): Promise<number> {
  const [rows] = await connection.query<RowDataPacket[]>(sql);
  return Number(rows[0].value);
}
async function metadata(connection: Connection) {
  const [rows] = await connection.query<RowDataPacket[]>(
    "SELECT TRIGGER_NAME, EVENT_OBJECT_TABLE, EVENT_MANIPULATION, ACTION_TIMING, ACTION_ORDER, ACTION_STATEMENT, SQL_MODE, DEFINER, CHARACTER_SET_CLIENT, COLLATION_CONNECTION, DATABASE_COLLATION, CREATED FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() ORDER BY TRIGGER_NAME"
  );
  return rows;
}
async function legacyContract(connection: Connection) {
  const contract = await readDatabaseContract(connection);
  for (const table of Object.values(contract))
    for (const trigger of Object.values(table.triggers ?? {}))
      delete (trigger as { actionOrder?: number }).actionOrder;
  return contract;
}
// Read-back policies in this harness are before/after comparison oracles for
// fixtures we just created under controlled settings. They are not approved
// deployment policies and must never be used to auto-accept a live database.
async function assertContext(
  connection: Connection,
  policy: TriggerExecutionPolicy
) {
  await assertTriggerExecutionContext(connection, Object.keys(policy), policy);
}
async function assertContextDrift(
  connection: Connection,
  policy: TriggerExecutionPolicy
) {
  await assert.rejects(
    assertContext(connection, policy),
    /TRIGGER_EXECUTION_CONTEXT_DRIFT/
  );
}
async function sqlError(
  operation: () => Promise<unknown>,
  errno: number,
  sqlState?: string
): Promise<SqlFailure> {
  let observed: SqlFailure | undefined;
  try {
    await operation();
  } catch (error) {
    observed = failure(error);
  }
  assert.ok(observed, `Expected MySQL error ${errno}`);
  assert.equal(observed.errno, errno);
  if (sqlState) assert.equal(observed.sqlState, sqlState);
  return observed;
}
async function runCase(
  id: string,
  execute: () => Promise<Record<string, unknown>>
) {
  try {
    report.cases.push({ id, status: "PASS", observations: await execute() });
    console.info(`PASS: ${id}`);
  } catch (error) {
    report.cases.push({ id, status: "FAIL", error: failure(error) });
    throw error;
  }
}

try {
  const [server] = await admin.query<RowDataPacket[]>(
    "SELECT VERSION() AS version, @@version_comment AS versionComment, @@GLOBAL.activate_all_roles_on_login AS activateAllRoles, @@SESSION.sql_mode AS sessionSqlMode"
  );
  assert.match(server[0].version, /^8\./, "Native MySQL 8 is required");
  assert.doesNotMatch(server[0].version, /mariadb/i);
  report.environment = { ...server[0], loopback: true, disposable: true };

  await runCase("stored_sql_mode_strictness", async () => {
    const c = await newDatabase("strict");
    await c.query(
      "CREATE TABLE source_probe (id INT PRIMARY KEY, amount DECIMAL(12,2) NOT NULL) ENGINE=InnoDB"
    );
    await c.query(
      "CREATE TABLE audit_probe (id INT PRIMARY KEY, amount DECIMAL(4,2) NOT NULL) ENGINE=InnoDB"
    );
    const ddl =
      "CREATE TRIGGER audit_amount AFTER INSERT ON source_probe FOR EACH ROW INSERT INTO audit_probe (id, amount) VALUES (NEW.id, NEW.amount)";
    await c.query("SET SESSION sql_mode = ''");
    await c.query(ddl);
    const policy = await readTriggerExecutionContexts(c);
    const before = await legacyContract(c);
    await assertContext(c, policy);
    await c.query("SET SESSION sql_mode = 'STRICT_ALL_TABLES'");
    await c.query("INSERT INTO source_probe VALUES (1, 100.00)");
    const [warnings] = await c.query<RowDataPacket[]>("SHOW WARNINGS");
    // MySQL need not expose a trigger's warning in the caller's diagnostics.
    // The persisted value and strict-mode statement failure are the assertions.
    const nonStrictAmount = await scalar(
      c,
      "SELECT amount AS value FROM audit_probe WHERE id=1"
    );
    assert.equal(nonStrictAmount, 99.99);
    await c.query("DROP TRIGGER audit_amount");
    await c.query(ddl);
    assert.deepEqual(await legacyContract(c), before);
    await assertContextDrift(c, policy);
    await c.query("SET SESSION sql_mode = ''");
    const error = await sqlError(
      () => c.query("INSERT INTO source_probe VALUES (2, 100.00)"),
      1264,
      "22003"
    );
    assert.equal(
      await scalar(c, "SELECT COUNT(*) AS value FROM source_probe WHERE id=2"),
      0
    );
    assert.equal(
      await scalar(c, "SELECT COUNT(*) AS value FROM audit_probe WHERE id=2"),
      0
    );
    return {
      legacyContractSame: true,
      nonStrictAmount,
      nonStrictWarningCodes: warnings.map(row => row.Code),
      strictError: error,
      strictSourceRows: 0,
      strictAuditRows: 0,
      callerModeOpposite: true,
      contextDriftRejected: true,
    };
  });

  await runCase("stored_sql_mode_operator", async () => {
    const c = await newDatabase("operator");
    await c.query(
      "CREATE TABLE probe (id INT PRIMARY KEY, amount INT NOT NULL) ENGINE=InnoDB"
    );
    const ddl =
      "CREATE TRIGGER compute_amount BEFORE INSERT ON probe FOR EACH ROW SET NEW.amount = 1 || 2";
    await c.query("SET SESSION sql_mode = ''");
    await c.query(ddl);
    const policy = await readTriggerExecutionContexts(c);
    const before = await legacyContract(c);
    await c.query("SET SESSION sql_mode = 'PIPES_AS_CONCAT'");
    await c.query("INSERT INTO probe VALUES (1,0)");
    const logical = await scalar(
      c,
      "SELECT amount AS value FROM probe WHERE id=1"
    );
    await c.query("DROP TRIGGER compute_amount");
    await c.query(ddl);
    assert.deepEqual(await legacyContract(c), before);
    await assertContextDrift(c, policy);
    await c.query("SET SESSION sql_mode = ''");
    await c.query("INSERT INTO probe VALUES (2,0)");
    const concatenated = await scalar(
      c,
      "SELECT amount AS value FROM probe WHERE id=2"
    );
    assert.equal(logical, 1);
    assert.equal(concatenated, 12);
    return {
      legacyContractSame: true,
      logical,
      concatenated,
      callerModeOpposite: true,
      contextDriftRejected: true,
    };
  });

  await runCase("stored_connection_collation", async () => {
    const c = await newDatabase("collation");
    await c.query(
      "CREATE TABLE probe (id INT PRIMARY KEY, flag INT NOT NULL) ENGINE=InnoDB"
    );
    const ddl =
      "CREATE TRIGGER compare_letters BEFORE INSERT ON probe FOR EACH ROW SET NEW.flag = ('a' = 'A')";
    await c.query(ddl);
    const before = await legacyContract(c);
    const policy = await readTriggerExecutionContexts(c);
    await c.query("SET NAMES utf8mb4 COLLATE utf8mb4_bin");
    await c.query("INSERT INTO probe VALUES (1,0)");
    await c.query("DROP TRIGGER compare_letters");
    await c.query(ddl);
    assert.deepEqual(await legacyContract(c), before);
    await assertContextDrift(c, policy);
    await c.query("SET NAMES utf8mb4 COLLATE utf8mb4_0900_ai_ci");
    await c.query("INSERT INTO probe VALUES (2,0)");
    const insensitive = await scalar(
      c,
      "SELECT flag AS value FROM probe WHERE id=1"
    );
    const binary = await scalar(
      c,
      "SELECT flag AS value FROM probe WHERE id=2"
    );
    assert.equal(insensitive, 1);
    assert.equal(binary, 0);
    return {
      legacyContractSame: true,
      insensitive,
      binary,
      callerCollationOpposite: true,
      contextDriftRejected: true,
    };
  });

  await runCase("trigger_activation_order", async () => {
    const c = await newDatabase("order");
    await c.query(
      "CREATE TABLE probe (id INT PRIMARY KEY, amount INT NOT NULL) ENGINE=InnoDB"
    );
    const add =
      "CREATE TRIGGER add_one BEFORE INSERT ON probe FOR EACH ROW SET NEW.amount = NEW.amount + 1";
    const multiply =
      "CREATE TRIGGER multiply_two BEFORE INSERT ON probe FOR EACH ROW SET NEW.amount = NEW.amount * 2";
    await c.query(add);
    await c.query(multiply);
    const before = await readDatabaseContract(c);
    const legacy = await legacyContract(c);
    await c.query("INSERT INTO probe VALUES (1,10)");
    await c.query("DROP TRIGGER add_one");
    await c.query("DROP TRIGGER multiply_two");
    await c.query(multiply);
    await c.query(add);
    assert.deepEqual(await legacyContract(c), legacy);
    const drift = differences(before, await readDatabaseContract(c));
    assert.ok(
      drift.length === 2 && drift.every(item => item.includes("actionOrder"))
    );
    await c.query("INSERT INTO probe VALUES (2,10)");
    const addThenMultiply = await scalar(
      c,
      "SELECT amount AS value FROM probe WHERE id=1"
    );
    const multiplyThenAdd = await scalar(
      c,
      "SELECT amount AS value FROM probe WHERE id=2"
    );
    assert.equal(addThenMultiply, 22);
    assert.equal(multiplyThenAdd, 21);
    return {
      legacyContractSame: true,
      addThenMultiply,
      multiplyThenAdd,
      structuralDrift: drift,
    };
  });

  const finance = await newDatabase("finance");
  const database = `${prefix}_finance`;
  const definer = await newAccount("def");
  const operator = await newAccount("app");
  const mapped = await newAccount("mapped");
  const statements = sourceSql
    .split("--> statement-breakpoint")
    .map(sql => sql.trim())
    .filter(Boolean);
  const triggerStatements = statements.filter(sql =>
    /^CREATE TRIGGER\b/.test(sql)
  );
  const expectedTriggers: Record<string, Trigger> = {};
  applyTriggerDDL(expectedTriggers, sourceSql);
  assert.equal(triggerStatements.length, 6);
  assert.equal(Object.keys(expectedTriggers).length, 6);
  for (const sql of statements.filter(sql => !/^CREATE TRIGGER\b/.test(sql)))
    await finance.query(sql);
  for (const table of ["supplier_bank_profiles", "supplier_finance_events"]) {
    const qualified = `${quoteIdentifier(database)}.${quoteIdentifier(table)}`;
    for (const principal of [definer, mapped])
      await admin.query(
        `GRANT TRIGGER, SELECT ON ${qualified} TO ${account(principal.name)}`
      );
    await admin.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ${qualified} TO ${account(operator.name)}`
    );
  }
  await finance.query(
    "SET SESSION sql_mode = 'STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION'"
  );
  const createFinancialTrigger = (sql: string, name: string) =>
    finance.query(
      sql.replace(/^CREATE TRIGGER/, `CREATE DEFINER=${account(name)} TRIGGER`)
    );
  for (const sql of triggerStatements)
    await createFinancialTrigger(sql, definer.name);
  const app = await createConnection({
    ...options,
    database,
    user: operator.name,
    password: operator.password,
  });
  connections.push(app);
  const financialPolicy = await readTriggerExecutionContexts(finance);
  const financeLegacy = await legacyContract(finance);
  const bankChange = (version: number) =>
    app.query(
      "INSERT INTO supplier_finance_events (profileId,bankVersion,action,supersedesBankVersion,actorId) VALUES (1,?,'bank_change',?,11)",
      [version, version === 1 ? null : version - 1]
    );
  const profileVersion = () =>
    scalar(
      app,
      "SELECT bankVersion AS value FROM supplier_bank_profiles WHERE id=1"
    );
  const eventCount = () =>
    scalar(
      app,
      "SELECT COUNT(*) AS value FROM supplier_finance_events WHERE profileId=1"
    );

  await runCase("financial_source_triggers_restricted_principals", async () => {
    const contract = await readDatabaseContract(finance);
    const actual = Object.assign(
      {},
      ...Object.values(contract).map(table => table.triggers ?? {})
    );
    assert.deepEqual(actual, expectedTriggers);
    await assertContext(finance, financialPolicy);
    await app.query(
      "INSERT INTO supplier_bank_profiles (id,tenantId,supplierRef,bankVersion) VALUES (1,7,'probe-supplier',0)"
    );
    await bankChange(1);
    await app.query(
      "UPDATE supplier_bank_profiles SET bankVersion=1 WHERE id=1"
    );
    assert.equal(await profileVersion(), 1);
    assert.equal(await eventCount(), 1);
    return {
      financialTriggers: Object.keys(expectedTriggers).sort(),
      exactSourceBodiesMatch: true,
      appHasTriggerPrivilege: false,
      definerPrivileges: ["TRIGGER", "SELECT"],
      bankVersion: 1,
      events: 1,
    };
  });

  await runCase("financial_business_guard_rejections", async () => {
    const invalid = [
      [
        "nonzero_initial_version",
        "INSERT INTO supplier_bank_profiles (id,tenantId,supplierRef,bankVersion) VALUES (2,7,'bad-initial',3)",
      ],
      [
        "identity_change",
        "UPDATE supplier_bank_profiles SET tenantId=8 WHERE id=1",
      ],
      [
        "unreceipted_version",
        "UPDATE supplier_bank_profiles SET bankVersion=2 WHERE id=1",
      ],
      ["profile_delete", "DELETE FROM supplier_bank_profiles WHERE id=1"],
      [
        "event_update",
        "UPDATE supplier_finance_events SET actorId=12 WHERE profileId=1",
      ],
      ["event_delete", "DELETE FROM supplier_finance_events WHERE profileId=1"],
      [
        "orphan_event",
        "INSERT INTO supplier_finance_events (profileId,bankVersion,action,actorId) VALUES (999,1,'bank_change',11)",
      ],
    ];
    const errors = [];
    for (const [name, sql] of invalid)
      errors.push({
        name,
        ...(await sqlError(() => app.query(sql), 1644, "45000")),
      });
    assert.equal(await profileVersion(), 1);
    assert.equal(await eventCount(), 1);
    return { rejected: errors, bankVersionPreserved: 1, eventsPreserved: 1 };
  });

  await runCase("financial_revoked_select_same_metadata", async () => {
    const before = await metadata(finance);
    const qualified = `${quoteIdentifier(database)}.supplier_finance_events`;
    await app.beginTransaction();
    try {
      // Insert while permissions are valid. Revocation uses a separate admin
      // session and cannot commit the application's open business transaction.
      await bankChange(2);
      await admin.query(
        `REVOKE SELECT ON ${qualified} FROM ${account(definer.name)}`
      );
      assert.deepEqual(await metadata(finance), before);
      assert.deepEqual(await legacyContract(finance), financeLegacy);
      await assertContext(finance, financialPolicy);
      const error = await sqlError(
        () =>
          app.query(
            "UPDATE supplier_bank_profiles SET bankVersion=2 WHERE id=1"
          ),
        1142,
        "42000"
      );
      // Record the behavior of an already exercised trigger in this connection.
      // MySQL can retain privilege/table state; do not generalize the failed
      // UPDATE into a claim that every subsequent operation must immediately fail.
      let continuedInsertError: SqlFailure | null = null;
      try {
        await bankChange(3);
      } catch (error) {
        continuedInsertError = failure(error);
      }
      assert.equal(await profileVersion(), 1);
      assert.equal(
        await scalar(
          app,
          "SELECT COUNT(*) AS value FROM supplier_finance_events WHERE profileId=1 AND bankVersion=2"
        ),
        1,
        "An earlier statement in the transaction is not automatically rolled back"
      );
      const eventsBeforeRollback = await eventCount();
      await app.rollback();
      assert.equal(await eventCount(), 1);
      return {
        allTriggerMetadataSame: true,
        legacyContractSame: true,
        executionContextMetadataStillMatches: true,
        permissionError: error,
        sameTransactionInsertAfterRevocation: {
          outcome: continuedInsertError ? "REJECTED" : "ACCEPTED",
          error: continuedInsertError,
          eventsBeforeRollback,
        },
        earlierTransactionStatementSurvivedUntilExplicitRollback: true,
        eventsAfterRollback: 1,
        bankVersionAfterRollback: 1,
      };
    } finally {
      await app.rollback();
      await admin.query(
        `GRANT SELECT ON ${qualified} TO ${account(definer.name)}`
      );
    }
  });

  await runCase("financial_locked_definer_operates", async () => {
    const before = await metadata(finance);
    await admin.query(`ALTER USER ${account(definer.name)} ACCOUNT LOCK`);
    assert.deepEqual(await metadata(finance), before);
    await bankChange(2);
    await app.query(
      "UPDATE supplier_bank_profiles SET bankVersion=2 WHERE id=1"
    );
    assert.equal(await profileVersion(), 2);
    await assertContext(finance, financialPolicy);
    return {
      definerLocked: true,
      allTriggerMetadataSame: true,
      bankVersion: 2,
      events: await eventCount(),
    };
  });

  const mappedPolicy: TriggerExecutionPolicy = Object.fromEntries(
    Object.entries(financialPolicy).map(([name, context]) => [
      name,
      { ...context, definer: `${mapped.name}@127.0.0.1` },
    ])
  );
  await runCase("financial_explicit_definer_mapping", async () => {
    for (const sql of triggerStatements) {
      const name = /^CREATE TRIGGER (\w+)/.exec(sql)?.[1];
      assert.ok(name);
      await finance.query(`DROP TRIGGER ${quoteIdentifier(name)}`);
      await createFinancialTrigger(sql, mapped.name);
    }
    assert.deepEqual(await legacyContract(finance), financeLegacy);
    await assertContextDrift(finance, financialPolicy);
    await assertContext(finance, mappedPolicy);
    await bankChange(3);
    await app.query(
      "UPDATE supplier_bank_profiles SET bankVersion=3 WHERE id=1"
    );
    assert.equal(await profileVersion(), 3);
    return {
      legacyContractSame: true,
      originalBindingRejected: true,
      explicitlyMappedBindingAccepted: true,
      bankVersion: 3,
      events: await eventCount(),
    };
  });

  await runCase("financial_default_role_controls_privileges", async () => {
    assert.equal(
      Number(server[0].activateAllRoles),
      0,
      "This probe requires activate_all_roles_on_login=OFF; the harness never changes global settings"
    );
    const role = await newAccount("role", true);
    const qualified = `${quoteIdentifier(database)}.supplier_finance_events`;
    const before = await metadata(finance);
    await admin.query(
      `GRANT SELECT ON ${qualified} TO ${account(role.name, true)}`
    );
    await admin.query(
      `GRANT ${account(role.name, true)} TO ${account(mapped.name)}`
    );
    await bankChange(4);
    await admin.query(
      `REVOKE SELECT ON ${qualified} FROM ${account(mapped.name)}`
    );
    await admin.query(`SET DEFAULT ROLE NONE TO ${account(mapped.name)}`);
    const inactiveRoleError = await sqlError(
      () =>
        app.query("UPDATE supplier_bank_profiles SET bankVersion=4 WHERE id=1"),
      1142,
      "42000"
    );
    assert.equal(await profileVersion(), 3);
    await admin.query(
      `SET DEFAULT ROLE ${account(role.name, true)} TO ${account(mapped.name)}`
    );
    await app.query(
      "UPDATE supplier_bank_profiles SET bankVersion=4 WHERE id=1"
    );
    assert.equal(await profileVersion(), 4);
    assert.deepEqual(await metadata(finance), before);
    await assertContext(finance, mappedPolicy);
    return {
      allTriggerMetadataSame: true,
      activateAllRoles: false,
      inactiveRoleError,
      defaultRolePermitsOperation: true,
      bankVersion: 4,
    };
  });

  await runCase("financial_orphan_definer_is_unapproved", async () => {
    const name = "supplier_profile_initial";
    const sql = triggerStatements.find(statement =>
      statement.startsWith(`CREATE TRIGGER ${name} `)
    );
    assert.ok(sql);
    const missing = `${prefix}_missing`;
    const [users] = await admin.query<RowDataPacket[]>(
      "SELECT COUNT(*) AS n FROM mysql.user WHERE User=? AND Host='127.0.0.1'",
      [missing]
    );
    assert.equal(Number(users[0].n), 0);
    await finance.query(`DROP TRIGGER ${quoteIdentifier(name)}`);
    await createFinancialTrigger(sql, missing);
    const [warnings] = await finance.query<RowDataPacket[]>("SHOW WARNINGS");
    assert.deepEqual(await legacyContract(finance), financeLegacy);
    await assertContextDrift(finance, mappedPolicy);
    let runtimeError: SqlFailure | null = null;
    await app.beginTransaction();
    try {
      try {
        await app.query(
          "INSERT INTO supplier_bank_profiles (id,tenantId,supplierRef,bankVersion) VALUES (3,7,'orphan-context',0)"
        );
      } catch (error) {
        runtimeError = failure(error);
      }
    } finally {
      await app.rollback();
      await finance.query(`DROP TRIGGER ${quoteIdentifier(name)}`);
      await createFinancialTrigger(sql, mapped.name);
    }
    await assertContext(finance, mappedPolicy);
    return {
      legacyContractSame: true,
      unapprovedDefinerRejectedByPolicy: true,
      creationWarnings: warnings,
      runtimeOutcome: runtimeError ? "REJECTED" : "ACCEPTED",
      runtimeError,
      interpretation:
        "Observed for the recorded server version; MySQL documents orphan-trigger privilege checking as undefined",
      restoredApprovedBinding: true,
    };
  });

  assert.deepEqual(
    hashInputs(),
    report.source.executionFilesSha256,
    "Executed inputs changed during measurement"
  );
  report.status = "PASS";
} catch (error) {
  report.status = "FAIL";
  if (!report.cases.some(test => test.status === "FAIL"))
    report.cases.push({
      id: "setup_or_provenance",
      status: "FAIL",
      error: failure(error),
    });
  process.exitCode = 1;
} finally {
  for (const connection of connections.reverse()) {
    try {
      await connection.end();
    } catch (error) {
      report.cleanup.errors.push(failure(error));
    }
  }
  // Drop only resources recorded after this invocation successfully created them.
  // Schema removal also removes triggers before their definer accounts are dropped.
  for (const database of databases.reverse()) {
    try {
      await admin.query(`DROP DATABASE ${quoteIdentifier(database)}`);
      report.cleanup.databases.push(database);
    } catch (error) {
      report.cleanup.errors.push(failure(error));
    }
  }
  for (const principal of accounts.reverse()) {
    try {
      await admin.query(
        `DROP ${principal.role ? "ROLE" : "USER"} ${account(principal.name, principal.role)}`
      );
      report.cleanup.accounts.push(principal.name);
    } catch (error) {
      report.cleanup.errors.push(failure(error));
    }
  }
  try {
    await admin.end();
  } catch (error) {
    report.cleanup.errors.push(failure(error));
  }
  if (report.cleanup.errors.length) {
    report.status = "FAIL";
    process.exitCode = 1;
  }
  report.completedAt = new Date().toISOString();
  mkdirSync(dirname(receiptPath), { recursive: true });
  writeFileSync(receiptPath, `${JSON.stringify(report, null, 2)}\n`);
  console.info(
    `${report.status}: ${report.cases.filter(test => test.status === "PASS").length}/${report.cases.length} native cases; cleanup errors=${report.cleanup.errors.length}`
  );
}
