import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Connection } from "mysql2/promise";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertTriggerCreationContext,
  assertTriggerExecutionContext,
  loadTriggerExecutionPolicy,
  normalizeSqlMode,
  parseTriggerExecutionPolicy,
  readTriggerExecutionContexts,
  type TriggerExecutionContext,
  type TriggerExecutionPolicy,
} from "../../scripts/db/trigger-execution-context";
import {
  differences,
  readDatabaseContract,
} from "../../scripts/db/schema-contract";
import {
  applyTriggerDDL,
  type Trigger,
} from "../../scripts/db/trigger-contract";

const name = "supplier_profile_identity";
const body = "SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'immutable'";
const context: TriggerExecutionContext = {
  sqlMode: "NO_ENGINE_SUBSTITUTION,STRICT_TRANS_TABLES",
  definer: "ais_trigger_owner@localhost",
  characterSetClient: "utf8mb4",
  collationConnection: "utf8mb4_0900_ai_ci",
  databaseCollation: "utf8mb4_0900_ai_ci",
};
const policy: TriggerExecutionPolicy = { [name]: context };
const document = () => ({ version: 1, triggers: structuredClone(policy) });
const temporaryDirectories: string[] = [];

function policyFile(value: unknown): string {
  const directory = mkdtempSync(join(tmpdir(), "ais-trigger-policy-"));
  temporaryDirectories.push(directory);
  const path = join(directory, "policy.json");
  writeFileSync(path, JSON.stringify(value));
  return path;
}

function metadataRow(value = context, triggerName = name) {
  return {
    TRIGGER_NAME: triggerName,
    EVENT_OBJECT_TABLE: "supplier_bank_profiles",
    ACTION_TIMING: "BEFORE",
    EVENT_MANIPULATION: "UPDATE",
    ACTION_STATEMENT: body,
    ACTION_ORDER: 1,
    SQL_MODE: value.sqlMode,
    DEFINER: value.definer,
    CHARACTER_SET_CLIENT: value.characterSetClient,
    COLLATION_CONNECTION: value.collationConnection,
    DATABASE_COLLATION: value.databaseCollation,
  };
}

function metadataConnection(rows: Record<string, unknown>[]) {
  const query = vi.fn(async (sql: string) => {
    if (!/^\s*SELECT\b/i.test(sql))
      throw new Error("Context verification must not issue writes");
    if (sql.includes("information_schema.TRIGGERS")) return [rows];
    if (sql.includes("information_schema.TABLES"))
      return [
        [
          {
            TABLE_NAME: "supplier_bank_profiles",
            TABLE_TYPE: "BASE TABLE",
            ENGINE: "InnoDB",
          },
        ],
      ];
    if (
      sql.includes("information_schema.COLUMNS") ||
      sql.includes("information_schema.STATISTICS") ||
      sql.includes("information_schema.TABLE_CONSTRAINTS")
    )
      return [[]];
    throw new Error(`Unexpected metadata query: ${sql}`);
  });
  return { connection: { query } as unknown as Connection, query };
}

function creationConnection(value = context) {
  const query = vi.fn(async (sql: string) => {
    if (!/^\s*SELECT\b/i.test(sql))
      throw new Error("Creation preflight must not issue writes");
    return [
      [
        {
          ...metadataRow(value),
          ...value,
          CURRENT_USER: value.definer,
          currentUser: value.definer,
          DEFAULT_COLLATION_NAME: value.databaseCollation,
        },
      ],
    ];
  });
  return { connection: { query } as unknown as Connection, query };
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const directory of temporaryDirectories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe("approved trigger execution policy", () => {
  it("normalizes ordering, case and duplicates without deleting SQL modes", () => {
    expect(
      normalizeSqlMode(
        " strict_trans_tables,NO_ENGINE_SUBSTITUTION,STRICT_TRANS_TABLES "
      )
    ).toBe(context.sqlMode);
    expect(normalizeSqlMode("ANSI_QUOTES,PIPES_AS_CONCAT")).toBe(
      "ANSI_QUOTES,PIPES_AS_CONCAT"
    );
    expect(normalizeSqlMode("")).toBe("");
    expect(normalizeSqlMode("STRICT_TRANS_TABLES")).not.toBe(
      normalizeSqlMode("STRICT_TRANS_TABLES,NO_UNSIGNED_SUBTRACTION")
    );
  });

  it("accepts only the explicit approved context and canonicalizes its mode set", () => {
    const value = document();
    value.triggers[name].sqlMode = "strict_trans_tables,NO_ENGINE_SUBSTITUTION";
    expect(parseTriggerExecutionPolicy(value)).toEqual(policy);
  });

  it.each([
    ["null", null],
    ["an array", []],
    ["missing version", { triggers: policy }],
    ["unsupported version", { version: 2, triggers: policy }],
    ["missing trigger map", { version: 1 }],
    ["array trigger map", { version: 1, triggers: [] }],
    ["unknown top-level key", { ...document(), approveEverything: true }],
    [
      "missing context field",
      { version: 1, triggers: { [name]: { sqlMode: "" } } },
    ],
    [
      "unknown context key",
      {
        version: 1,
        triggers: { [name]: { ...context, ignorePrivileges: true } },
      },
    ],
    [
      "empty definer",
      { version: 1, triggers: { [name]: { ...context, definer: "" } } },
    ],
    [
      "non-string SQL mode",
      { version: 1, triggers: { [name]: { ...context, sqlMode: 1 } } },
    ],
    [
      "empty database collation",
      {
        version: 1,
        triggers: { [name]: { ...context, databaseCollation: "" } },
      },
    ],
  ])(
    "refuses %s instead of inventing an execution context",
    (_label, value) => {
      expect(() => parseTriggerExecutionPolicy(value)).toThrow();
    }
  );

  it("requires an approved file for existing or planned triggers", () => {
    vi.stubEnv("AIS_TRIGGER_POLICY_FILE", "");
    expect(() => loadTriggerExecutionPolicy([name])).toThrow();
    expect(loadTriggerExecutionPolicy([])).toEqual({});
    expect(() =>
      loadTriggerExecutionPolicy(
        [name],
        policyFile({ version: 1, triggers: {} })
      )
    ).toThrow();
  });

  it("loads the explicit file and rejects malformed JSON or an absent file", () => {
    const path = policyFile(document());
    vi.stubEnv("AIS_TRIGGER_POLICY_FILE", path);
    expect(loadTriggerExecutionPolicy([name])).toEqual(policy);
    writeFileSync(path, "{not-json}");
    expect(() => loadTriggerExecutionPolicy([name], path)).toThrow();
    expect(() =>
      loadTriggerExecutionPolicy([name], `${path}.absent`)
    ).toThrow();
  });
});

describe("stored context is part of financial trigger verification", () => {
  it("reads every stored execution attribute without writing database objects", async () => {
    const { connection, query } = metadataConnection([metadataRow()]);
    await expect(readTriggerExecutionContexts(connection)).resolves.toEqual(
      policy
    );
    await expect(
      assertTriggerExecutionContext(connection, [name], policy)
    ).resolves.toBeUndefined();
    expect(query.mock.calls.every(([sql]) => /^\s*SELECT\b/i.test(sql))).toBe(
      true
    );
  });

  it.each<[keyof TriggerExecutionContext, string]>([
    ["sqlMode", "NO_ENGINE_SUBSTITUTION"],
    ["definer", "other_owner@localhost"],
    ["characterSetClient", "latin1"],
    ["collationConnection", "utf8mb4_bin"],
    ["databaseCollation", "utf8mb4_bin"],
  ])("refuses unchanged trigger text when %s differs", async (field, value) => {
    const row = metadataRow({ ...context, [field]: value });
    expect(row.ACTION_STATEMENT).toBe(body);
    const { connection, query } = metadataConnection([row]);
    await expect(
      assertTriggerExecutionContext(connection, [name], policy)
    ).rejects.toThrow("TRIGGER_EXECUTION_CONTEXT_DRIFT");
    expect(query.mock.calls.every(([sql]) => /^\s*SELECT\b/i.test(sql))).toBe(
      true
    );
  });

  it("accepts an explicitly approved environment-specific principal mapping", async () => {
    const restored = { ...context, definer: "restore_trigger_owner@127.0.0.1" };
    const { connection } = metadataConnection([metadataRow(restored)]);
    await expect(
      assertTriggerExecutionContext(connection, [name], policy)
    ).rejects.toThrow("TRIGGER_EXECUTION_CONTEXT_DRIFT");
    await expect(
      assertTriggerExecutionContext(connection, [name], { [name]: restored })
    ).resolves.toBeUndefined();
  });

  it("accepts equivalent SQL mode sets with a different textual order", async () => {
    const { connection } = metadataConnection([
      metadataRow({
        ...context,
        sqlMode: "STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION",
      }),
    ]);
    await expect(
      assertTriggerExecutionContext(connection, [name], policy)
    ).resolves.toBeUndefined();
  });

  it("refuses missing trigger metadata and a substituted trigger name", async () => {
    for (const rows of [[], [metadataRow(context, "different_guard")]]) {
      const { connection } = metadataConnection(rows);
      await expect(
        assertTriggerExecutionContext(connection, [name], policy)
      ).rejects.toThrow("TRIGGER_EXECUTION_CONTEXT_DRIFT");
    }
  });

  it("does not mistake unavailable execution metadata for valid empty values", async () => {
    const row: Record<string, unknown> = metadataRow();
    delete row.SQL_MODE;
    const { connection } = metadataConnection([row]);
    await expect(
      assertTriggerExecutionContext(connection, [name], policy)
    ).rejects.toThrow();
  });
});

describe("trigger creation preflight", () => {
  it("accepts the explicitly configured creation context without changing it", async () => {
    const { connection, query } = creationConnection();
    await expect(
      assertTriggerCreationContext(connection, [name], policy)
    ).resolves.toBeUndefined();
    expect(query.mock.calls.every(([sql]) => /^\s*SELECT\b/i.test(sql))).toBe(
      true
    );
  });

  it.each<[keyof TriggerExecutionContext, string]>([
    ["definer", "migration_admin@localhost"],
    ["sqlMode", ""],
    ["characterSetClient", "latin1"],
    ["collationConnection", "utf8mb4_bin"],
    ["databaseCollation", "utf8mb4_bin"],
  ])("refuses mismatched %s before any DDL", async (field, value) => {
    const { connection, query } = creationConnection({
      ...context,
      [field]: value,
    });
    await expect(
      assertTriggerCreationContext(connection, [name], policy)
    ).rejects.toThrow();
    expect(query.mock.calls.every(([sql]) => /^\s*SELECT\b/i.test(sql))).toBe(
      true
    );
  });
});

describe("supported trigger ordering and migration execution context", () => {
  it("detects a different ACTION_ORDER with identical trigger text", async () => {
    const initial = metadataConnection([metadataRow()]);
    const reordered = metadataConnection([
      { ...metadataRow(), ACTION_ORDER: 2 },
    ]);
    const expected = await readDatabaseContract(initial.connection);
    const actual = await readDatabaseContract(reordered.connection);
    expect(differences(expected, actual)).toEqual([
      "schema.supplier_bank_profiles.triggers.supplier_profile_identity.actionOrder: expected 1, received 2",
    ]);
  });

  it.each([undefined, null, 0, -1, 1.5, "unavailable"])(
    "rejects invalid ACTION_ORDER %s instead of granting an order-one default",
    async actionOrder => {
      const { connection } = metadataConnection([
        { ...metadataRow(), ACTION_ORDER: actionOrder },
      ]);
      await expect(readDatabaseContract(connection)).rejects.toThrow();
    }
  );

  it("derives order one for supported immutable SQL and rejects competing triggers", () => {
    const triggers: Record<string, Trigger> = {};
    const ddl = `CREATE TRIGGER ${name} BEFORE UPDATE ON supplier_bank_profiles FOR EACH ROW ${body};`;
    expect(applyTriggerDDL(triggers, ddl)).toEqual([name]);
    expect(triggers[name].actionOrder).toBe(1);
    expect(() =>
      applyTriggerDDL(triggers, ddl.replace(name, "second_guard"))
    ).toThrow("UNSUPPORTED_TRIGGER_ORDER");
  });

  it.each([
    "SET sql_mode = 'ANSI_QUOTES';",
    "SET SESSION sql_mode = 'NO_ENGINE_SUBSTITUTION';",
    "SET @@SESSION.sql_mode = '';",
    "SET NAMES latin1;",
    "SET CHARACTER SET latin1;",
    "SET CHARACTER/* restore context */SET latin1;",
    "SET collation_connection = 'utf8mb4_bin';",
    "SET @@character_set_client = 'latin1';",
    "# Restore-time session configuration\nSET sql_mode = '';",
    "# MySQL executable comment\n/*!80000 SET NAMES latin1 */;",
    "USE other_database;",
    "ALTER DATABASE CHARACTER SET latin1;",
    "ALTER /* restore context */ DATABASE CHARACTER SET latin1;",
    "ALTER -- Restore context\n DATABASE CHARACTER SET latin1;",
    "ALTER /*!80000 DATABASE */ CHARACTER SET latin1;",
  ])("refuses unsupported creation-context mutation: %s", sql => {
    expect(() => applyTriggerDDL({}, sql)).toThrow();
  });
});
