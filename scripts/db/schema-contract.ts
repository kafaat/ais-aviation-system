import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { Connection, RowDataPacket } from "mysql2/promise";

import {
  applyTriggerDDL,
  triggerBodyHash,
  type Trigger,
} from "./trigger-contract";

export interface Column {
  name: string;
  type: string;
  notNull: boolean;
  autoincrement?: boolean;
  primaryKey?: boolean;
  onUpdate?: boolean;
  default?: unknown;
  generated?: unknown;
}
interface Index {
  name?: string;
  columns: string[];
  isUnique?: boolean;
  using?: string;
}
interface SnapshotForeignKey {
  name: string;
  tableFrom: string;
  columnsFrom: string[];
  tableTo: string;
  columnsTo: string[];
  onDelete?: string;
  onUpdate?: string;
}
interface ForeignKeyContract {
  columns: string[];
  referencedTable: string;
  referencedColumns: string[];
  onDelete: string;
  onUpdate: string;
}
interface CheckContract {
  expression: string;
  enforced: boolean;
}
export interface Snapshot {
  id: string;
  prevId: string;
  version: string;
  dialect: string;
  views?: Record<string, unknown>;
  triggers?: Record<string, Trigger>;
  tables: Record<
    string,
    {
      name: string;
      columns: Record<string, Column>;
      indexes: Record<string, Index>;
      compositePrimaryKeys: Record<string, Index>;
      uniqueConstraints: Record<string, Index>;
      foreignKeys: Record<string, SnapshotForeignKey>;
      checkConstraint?: Record<string, { name: string; value: string }>;
    }
  >;
}
export interface Migration {
  idx: number;
  tag: string;
  when: number;
  hash: string;
  createdTriggers: string[];
  snapshot: Snapshot;
}
export interface TableContract {
  triggers?: Record<string, Trigger>;
  foreignKeys?: Record<string, ForeignKeyContract>;
  checks?: Record<string, CheckContract>;
  columns: Record<
    string,
    {
      type: string;
      notNull: boolean;
      default: string | null;
      autoincrement: boolean;
      onUpdate: boolean;
    }
  >;
  indexes: Record<
    string,
    { columns: string[]; unique: boolean; using: string }
  >;
}
export type Contract = Record<string, TableContract>;

export function readHistory(root = "drizzle"): Migration[] {
  const journal = JSON.parse(
    readFileSync(join(root, "meta/_journal.json"), "utf8")
  ) as {
    entries: Array<{ idx: number; tag: string; when: number }>;
  };
  const files = readdirSync(root)
    .filter(n => /^\d{4}_.+\.sql$/.test(n))
    .sort();
  const expected = journal.entries.map(e => `${e.tag}.sql`).sort();
  if (
    JSON.stringify(files) !== JSON.stringify(expected) ||
    new Set(expected).size !== expected.length
  ) {
    throw new Error(
      "MIGRATION_JOURNAL_PARITY: SQL files must be journaled exactly once"
    );
  }
  let previousId = "00000000-0000-0000-0000-000000000000";
  let previousTime = -1;
  const triggers: Record<string, Trigger> = {};
  return journal.entries.map((e, i) => {
    if (
      e.idx !== i ||
      !Number.isSafeInteger(e.when) ||
      e.when <= previousTime ||
      !/^\d{4}_[\w-]+$/.test(e.tag)
    ) {
      throw new Error(
        "MIGRATION_JOURNAL_ORDER: invalid index, tag or timestamp"
      );
    }
    const snapshot = JSON.parse(
      readFileSync(
        join(root, `meta/${String(i).padStart(4, "0")}_snapshot.json`),
        "utf8"
      )
    ) as Snapshot;
    if (
      snapshot.prevId !== previousId ||
      snapshot.dialect !== "mysql" ||
      snapshot.version !== "5"
    ) {
      throw new Error(`MIGRATION_SNAPSHOT_CHAIN: ${e.tag}`);
    }
    previousId = snapshot.id;
    previousTime = e.when;
    const file = readFileSync(join(root, `${e.tag}.sql`));
    const createdTriggers = applyTriggerDDL(triggers, file.toString("utf8"));
    snapshot.triggers = { ...triggers };
    return {
      ...e,
      snapshot,
      createdTriggers,
      hash: createHash("sha256").update(file).digest("hex"),
    };
  });
}

export function normalizeType(type: string): string {
  return type
    .replace(/^boolean$/i, "tinyint(1)")
    .replace(
      /^(tinyint|smallint|mediumint|int|bigint)\(\d+\)(?! unsigned)/i,
      (s, t: string) => (s === "tinyint(1)" ? s : t)
    )
    .replace(/,\s+/g, ",");
}
function normalizeDefault(
  value: unknown,
  type: string,
  fromSnapshot = false
): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return value ? "1" : "0";
  let result = String(value);
  if (fromSnapshot && result.startsWith("'") && result.endsWith("'"))
    result = result.slice(1, -1).replace(/''/g, "'");
  if (
    /^(timestamp|datetime)/i.test(type) &&
    /^(\(*now\(\)\)*|current_timestamp(?:\(\d*\))?)$/i.test(result)
  )
    return "CURRENT_TIMESTAMP";
  if (
    /^(decimal|float|double|int|bigint|tinyint|boolean)/i.test(type) &&
    /^-?\d+(\.\d+)?$/.test(result)
  )
    result = result.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
  return result;
}

function normalizeReferenceAction(action = "NO ACTION"): string {
  const normalized = action.trim().replace(/\s+/g, " ").toUpperCase();
  // Only InnoDB contracts are accepted. Its NO ACTION and omitted actions
  // have the same immediate restriction as RESTRICT (no deferred checks).
  if (normalized === "NO ACTION") return "RESTRICT";
  if (["RESTRICT", "CASCADE", "SET NULL"].includes(normalized))
    return normalized;
  throw new Error(`UNSUPPORTED_REFERENCE_ACTION: ${action}`);
}

function normalizeCheckExpression(expression: string, table: string): string {
  if (typeof expression !== "string" || !expression.trim())
    throw new Error(`UNSUPPORTED_CHECK_EXPRESSION: ${table}`);
  // Tokenize without changing quoted values. Drizzle qualifies local column
  // names and MySQL adds outer parentheses; neither changes the condition.
  // Other rewrites remain visible as drift, rather than assuming equivalence.
  const tokens =
    expression.match(
      /'(?:''|\\[\s\S]|[^'\\])*'|"(?:""|\\[\s\S]|[^"\\])*"|`(?:``|[^`])*`|[\p{L}\p{N}_$]+(?:\.[0-9]+)?|<=>|->>|->|<=|>=|<>|!=|&&|\|\||<<|>>|[^\s]/gu
    ) ?? [];
  if (tokens.some(token => ["'", '"', "`", ";", "#"].includes(token)))
    throw new Error(`UNSUPPORTED_CHECK_EXPRESSION: ${table}`);
  let normalized: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (
      (tokens[i] === table || tokens[i] === quoteIdentifier(table)) &&
      tokens[i + 1] === "." &&
      /^(?:`(?:``|[^`])+`|[\p{L}_$][\p{L}\p{N}_$]*)$/u.test(tokens[i + 2] ?? "")
    ) {
      i += 1;
      continue;
    }
    if (
      (tokens[i] === "/" && tokens[i + 1] === "*") ||
      (tokens[i] === "-" && tokens[i + 1] === "-")
    )
      throw new Error(`UNSUPPORTED_CHECK_EXPRESSION: ${table}`);
    normalized.push(tokens[i]);
  }
  let depth = 0;
  for (const token of normalized) {
    if (token === "(") depth++;
    if (token === ")") depth--;
    if (depth < 0) throw new Error(`UNSUPPORTED_CHECK_EXPRESSION: ${table}`);
  }
  if (depth) throw new Error(`UNSUPPORTED_CHECK_EXPRESSION: ${table}`);
  while (normalized[0] === "(" && normalized.at(-1) === ")") {
    depth = 0;
    const wrapsAll = normalized.every((token, index) => {
      if (token === "(") depth++;
      if (token === ")") depth--;
      return depth > 0 || index === normalized.length - 1;
    });
    if (!wrapsAll) break;
    normalized = normalized.slice(1, -1);
  }
  if (!normalized.length)
    throw new Error(`UNSUPPORTED_CHECK_EXPRESSION: ${table}`);
  return normalized.join(" ");
}

export function snapshotContract(snapshot: Snapshot): Contract {
  if (Object.keys(snapshot.views ?? {}).length)
    throw new Error(
      "UNSUPPORTED_CONTRACT: views require explicit verification"
    );
  const result: Contract = {};
  for (const [name, table] of Object.entries(snapshot.tables)) {
    const out: TableContract = { columns: {}, indexes: {} };
    for (const [key, c] of Object.entries(table.columns)) {
      if (c.generated)
        throw new Error(
          `UNSUPPORTED_CONTRACT: generated column ${name}.${key}`
        );
      out.columns[key] = {
        type: normalizeType(c.type),
        notNull: c.notNull,
        default: normalizeDefault(c.default, c.type, true),
        autoincrement: !!c.autoincrement,
        onUpdate: !!c.onUpdate,
      };
      if (c.primaryKey)
        out.indexes.PRIMARY = { columns: [key], unique: true, using: "BTREE" };
    }
    for (const index of Object.values(table.compositePrimaryKeys ?? {}))
      out.indexes.PRIMARY = {
        columns: index.columns,
        unique: true,
        using: "BTREE",
      };
    for (const [key, index] of Object.entries(table.indexes ?? {}))
      out.indexes[key] = {
        columns: index.columns,
        unique: !!index.isUnique,
        using: (index.using ?? "BTREE").toUpperCase(),
      };
    for (const [key, index] of Object.entries(table.uniqueConstraints ?? {}))
      out.indexes[key] = {
        columns: index.columns,
        unique: true,
        using: "BTREE",
      };
    for (const [key, fk] of Object.entries(table.foreignKeys ?? {}).sort()) {
      const referenced = snapshot.tables[fk.tableTo];
      if (
        fk.name !== key ||
        fk.tableFrom !== name ||
        !referenced ||
        !Array.isArray(fk.columnsFrom) ||
        !Array.isArray(fk.columnsTo) ||
        !fk.columnsFrom.length ||
        fk.columnsFrom.length !== fk.columnsTo.length ||
        new Set(fk.columnsFrom).size !== fk.columnsFrom.length ||
        new Set(fk.columnsTo).size !== fk.columnsTo.length ||
        !fk.columnsFrom.every(
          column =>
            typeof column === "string" && Object.hasOwn(table.columns, column)
        ) ||
        !fk.columnsTo.every(
          column =>
            typeof column === "string" &&
            Object.hasOwn(referenced.columns, column)
        )
      )
        throw new Error(`UNSUPPORTED_SNAPSHOT_FOREIGN_KEY: ${name}.${key}`);
      (out.foreignKeys ??= {})[key] = {
        columns: [...fk.columnsFrom],
        referencedTable: fk.tableTo,
        referencedColumns: [...fk.columnsTo],
        onDelete: normalizeReferenceAction(fk.onDelete),
        onUpdate: normalizeReferenceAction(fk.onUpdate),
      };
    }
    for (const [key, check] of Object.entries(
      table.checkConstraint ?? {}
    ).sort()) {
      if (check.name !== key)
        throw new Error(`UNSUPPORTED_SNAPSHOT_CHECK: ${name}.${key}`);
      (out.checks ??= {})[key] = {
        expression: normalizeCheckExpression(check.value, name),
        // Drizzle's MySQL snapshot does not express NOT ENFORCED. Always
        // compare this with TABLE_CONSTRAINTS.ENFORCED so disabling a check
        // cannot be accepted just because its name/expression still match.
        enforced: true,
      };
    }
    result[name] = out;
  }
  for (const [name, trigger] of Object.entries(snapshot.triggers ?? {})) {
    if (!result[trigger.table])
      throw new Error(`UNKNOWN_TRIGGER_TABLE: ${name}`);
    (result[trigger.table].triggers ??= {})[name] = trigger;
  }
  return result;
}

export async function readDatabaseContract(
  connection: Connection
): Promise<Contract> {
  const [tables] = await connection.query<RowDataPacket[]>(
    "SELECT TABLE_NAME, TABLE_TYPE, ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()"
  );
  const result: Contract = {};
  // Fingerprints must not depend on MySQL's metadata row order.
  for (const t of tables.sort((a, b) =>
    a.TABLE_NAME < b.TABLE_NAME ? -1 : a.TABLE_NAME > b.TABLE_NAME ? 1 : 0
  )) {
    if (t.TABLE_NAME === "__drizzle_migrations") continue;
    if (t.TABLE_TYPE !== "BASE TABLE" || t.ENGINE !== "InnoDB")
      throw new Error(`UNSUPPORTED_DATABASE_OBJECT: ${t.TABLE_NAME}`);
    result[t.TABLE_NAME] = { columns: {}, indexes: {} };
  }
  const [columns] = await connection.query<RowDataPacket[]>(
    "SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA, GENERATION_EXPRESSION FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME, ORDINAL_POSITION"
  );
  for (const c of columns) {
    if (c.TABLE_NAME === "__drizzle_migrations") continue;
    if (
      c.GENERATION_EXPRESSION ||
      /on update (?!CURRENT_TIMESTAMP)/i.test(c.EXTRA)
    )
      throw new Error(
        `UNSUPPORTED_DATABASE_COLUMN: ${c.TABLE_NAME}.${c.COLUMN_NAME}`
      );
    result[c.TABLE_NAME].columns[c.COLUMN_NAME] = {
      type: normalizeType(c.COLUMN_TYPE),
      notNull: c.IS_NULLABLE === "NO",
      default: normalizeDefault(c.COLUMN_DEFAULT, c.COLUMN_TYPE),
      autoincrement: /auto_increment/i.test(c.EXTRA),
      onUpdate: /on update CURRENT_TIMESTAMP/i.test(c.EXTRA),
    };
  }
  const [indexes] = await connection.query<RowDataPacket[]>(
    "SELECT TABLE_NAME, INDEX_NAME, NON_UNIQUE, COLUMN_NAME, SUB_PART, COLLATION, INDEX_TYPE, IS_VISIBLE, EXPRESSION FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX"
  );
  for (const i of indexes) {
    if (i.TABLE_NAME === "__drizzle_migrations") continue;
    if (
      i.SUB_PART !== null ||
      i.EXPRESSION !== null ||
      i.COLLATION !== "A" ||
      i.IS_VISIBLE !== "YES"
    )
      throw new Error(
        `UNSUPPORTED_DATABASE_INDEX: ${i.TABLE_NAME}.${i.INDEX_NAME}`
      );
    const index = (result[i.TABLE_NAME].indexes[i.INDEX_NAME] ??= {
      columns: [],
      unique: !i.NON_UNIQUE,
      using: i.INDEX_TYPE,
    });
    index.columns.push(i.COLUMN_NAME);
  }
  const [triggers] = await connection.query<RowDataPacket[]>(
    "SELECT TRIGGER_NAME, EVENT_OBJECT_TABLE, ACTION_TIMING, EVENT_MANIPULATION, ACTION_STATEMENT, ACTION_ORDER FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() ORDER BY TRIGGER_NAME"
  );
  for (const row of triggers) {
    const table = result[row.EVENT_OBJECT_TABLE];
    if (!table)
      throw new Error(`UNSUPPORTED_DATABASE_TRIGGER: ${row.TRIGGER_NAME}`);
    const actionOrder = Number(row.ACTION_ORDER);
    if (!Number.isSafeInteger(actionOrder) || actionOrder < 1)
      throw new Error(
        `UNSUPPORTED_DATABASE_TRIGGER_ORDER: ${row.TRIGGER_NAME}`
      );
    (table.triggers ??= {})[row.TRIGGER_NAME] = {
      table: row.EVENT_OBJECT_TABLE,
      timing: row.ACTION_TIMING,
      event: row.EVENT_MANIPULATION,
      bodyHash: triggerBodyHash(row.ACTION_STATEMENT),
      actionOrder,
    };
  }
  const [constraints] = await connection.query<RowDataPacket[]>(
    "SELECT tc.TABLE_NAME, tc.CONSTRAINT_NAME, tc.CONSTRAINT_TYPE, tc.ENFORCED, kcu.COLUMN_NAME, kcu.ORDINAL_POSITION, (kcu.REFERENCED_TABLE_SCHEMA = DATABASE()) AS REFERENCED_SAME_SCHEMA, kcu.REFERENCED_TABLE_NAME, kcu.REFERENCED_COLUMN_NAME, rc.DELETE_RULE, rc.UPDATE_RULE, rc.MATCH_OPTION, cc.CHECK_CLAUSE FROM information_schema.TABLE_CONSTRAINTS tc LEFT JOIN information_schema.KEY_COLUMN_USAGE kcu ON tc.CONSTRAINT_TYPE = 'FOREIGN KEY' AND kcu.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND kcu.TABLE_SCHEMA = tc.TABLE_SCHEMA AND kcu.TABLE_NAME = tc.TABLE_NAME AND kcu.CONSTRAINT_NAME = tc.CONSTRAINT_NAME LEFT JOIN information_schema.REFERENTIAL_CONSTRAINTS rc ON tc.CONSTRAINT_TYPE = 'FOREIGN KEY' AND rc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND rc.TABLE_NAME = tc.TABLE_NAME AND rc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME LEFT JOIN information_schema.CHECK_CONSTRAINTS cc ON tc.CONSTRAINT_TYPE = 'CHECK' AND cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME WHERE tc.CONSTRAINT_SCHEMA = DATABASE() AND tc.CONSTRAINT_TYPE IN ('FOREIGN KEY', 'CHECK') ORDER BY tc.TABLE_NAME, tc.CONSTRAINT_NAME, kcu.ORDINAL_POSITION"
  );
  constraints.sort((a, b) => {
    for (const key of ["TABLE_NAME", "CONSTRAINT_NAME"])
      if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
    return Number(a.ORDINAL_POSITION) - Number(b.ORDINAL_POSITION);
  });
  for (const row of constraints) {
    const table = result[row.TABLE_NAME];
    const identity = `${row.TABLE_NAME}.${row.CONSTRAINT_NAME}`;
    if (!table || !row.CONSTRAINT_NAME)
      throw new Error(`UNSUPPORTED_DATABASE_CONSTRAINT: ${identity}`);
    if (row.CONSTRAINT_TYPE === "CHECK") {
      if (
        typeof row.CHECK_CLAUSE !== "string" ||
        !["YES", "NO"].includes(row.ENFORCED) ||
        table.checks?.[row.CONSTRAINT_NAME]
      )
        throw new Error(`UNSUPPORTED_DATABASE_CHECK: ${identity}`);
      (table.checks ??= {})[row.CONSTRAINT_NAME] = {
        expression: normalizeCheckExpression(row.CHECK_CLAUSE, row.TABLE_NAME),
        enforced: row.ENFORCED === "YES",
      };
      continue;
    }
    const referenced = result[row.REFERENCED_TABLE_NAME];
    if (
      row.CONSTRAINT_TYPE !== "FOREIGN KEY" ||
      row.ENFORCED !== "YES" ||
      row.MATCH_OPTION !== "NONE" ||
      Number(row.REFERENCED_SAME_SCHEMA) !== 1 ||
      !referenced ||
      typeof row.COLUMN_NAME !== "string" ||
      typeof row.REFERENCED_COLUMN_NAME !== "string" ||
      !Object.hasOwn(table.columns, row.COLUMN_NAME) ||
      !Object.hasOwn(referenced.columns, row.REFERENCED_COLUMN_NAME) ||
      typeof row.DELETE_RULE !== "string" ||
      typeof row.UPDATE_RULE !== "string"
    )
      throw new Error(`UNSUPPORTED_DATABASE_FOREIGN_KEY: ${identity}`);
    const onDelete = normalizeReferenceAction(row.DELETE_RULE);
    const onUpdate = normalizeReferenceAction(row.UPDATE_RULE);
    const fk = ((table.foreignKeys ??= {})[row.CONSTRAINT_NAME] ??= {
      columns: [],
      referencedTable: row.REFERENCED_TABLE_NAME,
      referencedColumns: [],
      onDelete,
      onUpdate,
    });
    if (
      Number(row.ORDINAL_POSITION) !== fk.columns.length + 1 ||
      fk.referencedTable !== row.REFERENCED_TABLE_NAME ||
      fk.onDelete !== onDelete ||
      fk.onUpdate !== onUpdate ||
      fk.columns.includes(row.COLUMN_NAME) ||
      fk.referencedColumns.includes(row.REFERENCED_COLUMN_NAME)
    )
      throw new Error(`UNSUPPORTED_DATABASE_FOREIGN_KEY: ${identity}`);
    fk.columns.push(row.COLUMN_NAME);
    fk.referencedColumns.push(row.REFERENCED_COLUMN_NAME);
  }
  return result;
}

export function differences(
  expected: unknown,
  actual: unknown,
  path = "schema"
): string[] {
  if (
    expected !== null &&
    actual !== null &&
    typeof expected === "object" &&
    typeof actual === "object"
  ) {
    const e = expected as Record<string, unknown>,
      a = actual as Record<string, unknown>;
    return [...new Set([...Object.keys(e), ...Object.keys(a)])]
      .sort()
      .flatMap(k => differences(e[k], a[k], `${path}.${k}`));
  }
  return expected === actual
    ? []
    : [
        `${path}: expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`,
      ];
}

export async function appliedMigrationCount(
  connection: Connection,
  history: Migration[]
): Promise<number> {
  const [exists] = await connection.query<RowDataPacket[]>(
    "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '__drizzle_migrations'"
  );
  if (!exists.length) return 0;
  const [rows] = await connection.query<RowDataPacket[]>(
    "SELECT hash, created_at FROM __drizzle_migrations ORDER BY id"
  );
  for (const [i, row] of rows.entries()) {
    if (
      !history[i] ||
      row.hash !== history[i].hash ||
      Number(row.created_at) !== history[i].when
    )
      throw new Error(
        `MIGRATION_HISTORY_MISMATCH: entry ${i}; restore the original journal/SQL before proceeding`
      );
  }
  return rows.length;
}

export const quoteIdentifier = (name: string) =>
  `\`${name.replace(/`/g, "``")}\``;

// Check all new constraints before the first DDL; MySQL DDL is not transactional.
// Report aggregate conflicts only, never passenger/payment values.
export async function assertDataCompatible(
  connection: Connection,
  before: Contract,
  after: Contract
): Promise<void> {
  // Reading existing constraints is distinct from approving new enforcement.
  // Preserve the previous fail-closed migration boundary until legacy orphan/
  // tenant data audits, deletion policy and native migration receipts exist.
  // Cover new tables and removals too; do this before any data-guard query.
  for (const table of new Set([
    ...Object.keys(before),
    ...Object.keys(after),
  ])) {
    for (const kind of ["foreignKeys", "checks"] as const) {
      if (
        differences(before[table]?.[kind] ?? {}, after[table]?.[kind] ?? {})
          .length
      )
        throw new Error(
          `MIGRATION_CONSTRAINT_REVIEW_REQUIRED: ${table}.${kind}; constraint changes require a separate reviewed migration`
        );
    }
  }
  for (const [table, old] of Object.entries(before)) {
    const target = after[table];
    if (!target)
      throw new Error(`DESTRUCTIVE_MIGRATION: dropped table ${table}`);
    for (const [column, oldColumn] of Object.entries(old.columns)) {
      const next = target.columns[column];
      if (!next)
        throw new Error(
          `DESTRUCTIVE_MIGRATION: dropped column ${table}.${column}`
        );
      if (!oldColumn.notNull && next.notNull) {
        const [rows] = await connection.query<RowDataPacket[]>(
          `SELECT COUNT(*) AS conflicts FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(column)} IS NULL`
        );
        if (Number(rows[0].conflicts))
          throw new Error(
            `MIGRATION_NULL_CONFLICT: ${table}.${column}; rows=${rows[0].conflicts}`
          );
      }
    }
    for (const [name, index] of Object.entries(target.indexes)) {
      if (!index.unique || !index.columns.every(c => c in old.columns))
        continue;
      if (
        Object.values(old.indexes).some(
          i =>
            i.unique &&
            JSON.stringify(i.columns) === JSON.stringify(index.columns)
        )
      )
        continue;
      const cols = index.columns.map(quoteIdentifier);
      const [rows] = await connection.query<RowDataPacket[]>(
        `SELECT COUNT(*) AS conflicts FROM (SELECT 1 FROM ${quoteIdentifier(table)} WHERE ${cols.map(c => `${c} IS NOT NULL`).join(" AND ")} GROUP BY ${cols.join(",")} HAVING COUNT(*) > 1) AS duplicate_groups`
      );
      if (Number(rows[0].conflicts))
        throw new Error(
          `MIGRATION_UNIQUE_CONFLICT: ${table}.${name}; groups=${rows[0].conflicts}`
        );
    }
  }
}
