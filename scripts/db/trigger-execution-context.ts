import { readFileSync } from "node:fs";
import type { Connection, RowDataPacket } from "mysql2/promise";

export interface TriggerExecutionContext {
  sqlMode: string;
  definer: string;
  characterSetClient: string;
  collationConnection: string;
  databaseCollation: string;
}

export type TriggerExecutionPolicy = Record<string, TriggerExecutionContext>;

const fields = [
  "sqlMode",
  "definer",
  "characterSetClient",
  "collationConnection",
  "databaseCollation",
] as const;

/** Token ordering is presentation; adding/removing a mode changes semantics. */
export function normalizeSqlMode(mode: string): string {
  if (typeof mode !== "string") throw new Error("INVALID_TRIGGER_SQL_MODE");
  const tokens = mode.split(",").map(token => token.trim().toUpperCase());
  if (tokens.some(token => token && !/^[A-Z0-9_]+$/.test(token)))
    throw new Error("INVALID_TRIGGER_SQL_MODE");
  return [...new Set(tokens.filter(Boolean))].sort().join(",");
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]) {
  return (
    Object.keys(value).length === keys.length &&
    keys.every(key => Object.hasOwn(value, key))
  );
}

export function parseTriggerExecutionPolicy(
  value: unknown
): TriggerExecutionPolicy {
  if (
    !object(value) ||
    !exactKeys(value, ["version", "triggers"]) ||
    value.version !== 1 ||
    !object(value.triggers)
  )
    throw new Error(
      "INVALID_TRIGGER_EXECUTION_POLICY: expected version 1 and triggers"
    );
  const result: TriggerExecutionPolicy = Object.create(null);
  for (const [name, context] of Object.entries(value.triggers)) {
    if (
      !/^\w+$/.test(name) ||
      ["__proto__", "constructor", "prototype"].includes(name) ||
      !object(context) ||
      !exactKeys(context, fields) ||
      fields.some(field => typeof context[field] !== "string")
    )
      throw new Error(`INVALID_TRIGGER_EXECUTION_POLICY: ${name}`);
    const typed = context as unknown as TriggerExecutionContext;
    if (
      !/^[^\s\x00]+@[^\s@\x00]+$/.test(typed.definer) ||
      [
        typed.characterSetClient,
        typed.collationConnection,
        typed.databaseCollation,
      ].some(value => !/^[a-z0-9_]+$/.test(value))
    )
      throw new Error(`INVALID_TRIGGER_EXECUTION_POLICY: ${name}`);
    result[name] = { ...typed, sqlMode: normalizeSqlMode(typed.sqlMode) };
  }
  return result;
}

function requireEntries(names: string[], policy: TriggerExecutionPolicy): void {
  for (const name of names)
    if (!Object.hasOwn(policy, name))
      throw new Error(`TRIGGER_EXECUTION_POLICY_MISSING: ${name}`);
}

/** The expected policy is operator-reviewed input, never copied from live rows. */
export function loadTriggerExecutionPolicy(
  names: string[],
  path = process.env.AIS_TRIGGER_POLICY_FILE
): TriggerExecutionPolicy {
  if (!names.length) return {};
  if (!path)
    throw new Error(
      "TRIGGER_EXECUTION_POLICY_REQUIRED: set AIS_TRIGGER_POLICY_FILE"
    );
  const policy = parseTriggerExecutionPolicy(
    JSON.parse(readFileSync(path, "utf8"))
  );
  requireEntries(names, policy);
  return policy;
}

function contextFromRow(row: RowDataPacket): TriggerExecutionContext {
  const values = {
    sqlMode: row.SQL_MODE,
    definer: row.DEFINER,
    characterSetClient: row.CHARACTER_SET_CLIENT,
    collationConnection: row.COLLATION_CONNECTION,
    databaseCollation: row.DATABASE_COLLATION,
  };
  if (fields.some(field => typeof values[field] !== "string"))
    throw new Error("UNREADABLE_TRIGGER_EXECUTION_CONTEXT");
  return { ...values, sqlMode: normalizeSqlMode(values.sqlMode) };
}

export async function readTriggerExecutionContexts(
  connection: Connection
): Promise<TriggerExecutionPolicy> {
  const [rows] = await connection.query<RowDataPacket[]>(
    "SELECT TRIGGER_NAME, SQL_MODE, DEFINER, CHARACTER_SET_CLIENT, COLLATION_CONNECTION, DATABASE_COLLATION FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() ORDER BY TRIGGER_NAME"
  );
  const result: TriggerExecutionPolicy = Object.create(null);
  for (const row of rows) {
    if (
      typeof row.TRIGGER_NAME !== "string" ||
      Object.hasOwn(result, row.TRIGGER_NAME)
    )
      throw new Error("UNREADABLE_TRIGGER_EXECUTION_CONTEXT");
    result[row.TRIGGER_NAME] = contextFromRow(row);
  }
  return result;
}

function contextDifferences(
  name: string,
  expected: TriggerExecutionContext,
  actual: TriggerExecutionContext
): string[] {
  return fields.flatMap(field => {
    const e =
      field === "sqlMode" ? normalizeSqlMode(expected[field]) : expected[field];
    return e === actual[field]
      ? []
      : [
          `${name}.${field}: expected ${JSON.stringify(e)}, received ${JSON.stringify(actual[field])}`,
        ];
  });
}

/** Read-only: this verifies stored context, not mutable grants or runtime success. */
export async function assertTriggerExecutionContext(
  connection: Connection,
  names: string[],
  policy: TriggerExecutionPolicy
): Promise<void> {
  requireEntries(names, policy);
  const actual = await readTriggerExecutionContexts(connection);
  const gaps = [...new Set([...names, ...Object.keys(actual)])]
    .sort()
    .flatMap(name => {
      if (!names.includes(name)) return [`${name}: unexpected trigger`];
      if (!Object.hasOwn(actual, name)) return [`${name}: missing trigger`];
      return contextDifferences(name, policy[name], actual[name]);
    });
  if (gaps.length)
    throw new Error(
      `TRIGGER_EXECUTION_CONTEXT_DRIFT: no repair performed\n${gaps.join("\n")}`
    );
}

/** CREATE TRIGGER in immutable migrations omits DEFINER and inherits this session.
 * Refuse before the first DDL if it would create any trigger outside its policy.
 * Never change session modes here: that would also change earlier data migrations.
 */
export async function assertTriggerCreationContext(
  connection: Connection,
  names: string[],
  policy: TriggerExecutionPolicy
): Promise<void> {
  if (!names.length) return;
  requireEntries(names, policy);
  const [rows] = await connection.query<RowDataPacket[]>(
    "SELECT CURRENT_USER() AS DEFINER, @@SESSION.sql_mode AS SQL_MODE, @@SESSION.character_set_client AS CHARACTER_SET_CLIENT, @@SESSION.collation_connection AS COLLATION_CONNECTION, DEFAULT_COLLATION_NAME AS DATABASE_COLLATION FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = DATABASE()"
  );
  if (rows.length !== 1) throw new Error("UNREADABLE_TRIGGER_CREATION_CONTEXT");
  const actual = contextFromRow(rows[0]);
  const gaps = [...new Set(names)].flatMap(name =>
    contextDifferences(name, policy[name], actual)
  );
  if (gaps.length)
    throw new Error(
      `TRIGGER_CREATION_CONTEXT_MISMATCH: no DDL executed\n${gaps.join("\n")}`
    );
}

export const triggerVerificationScope = {
  storedExecutionContext: "PASS",
  effectivePrivileges: "NOT_MEASURED",
  runtimeBehavior: "NOT_MEASURED",
} as const;
