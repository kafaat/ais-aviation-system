import { describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  int,
  mysqlTable,
} from "drizzle-orm/mysql-core";
import type { Connection } from "mysql2/promise";
import {
  assertDataCompatible,
  differences,
  readDatabaseContract,
  snapshotContract,
  type Snapshot,
} from "../../scripts/db/schema-contract";

const snapshot = (): Snapshot => ({
  id: "fixture",
  prevId: "previous",
  version: "5",
  dialect: "mysql",
  tables: {
    bookings: {
      name: "bookings",
      columns: {
        tenantId: { name: "tenantId", type: "int", notNull: true },
        id: { name: "id", type: "int", notNull: true },
      },
      indexes: {},
      compositePrimaryKeys: {
        bookings_tenant_id_pk: { columns: ["tenantId", "id"] },
      },
      uniqueConstraints: {},
      foreignKeys: {},
    },
    passengers: {
      name: "passengers",
      columns: {
        tenantId: { name: "tenantId", type: "int", notNull: true },
        bookingId: { name: "bookingId", type: "int", notNull: true },
      },
      indexes: {
        passenger_booking_idx: {
          columns: ["tenantId", "bookingId"],
          isUnique: false,
        },
      },
      compositePrimaryKeys: {},
      uniqueConstraints: {},
      foreignKeys: {
        passenger_booking: {
          name: "passenger_booking",
          tableFrom: "passengers",
          columnsFrom: ["tenantId", "bookingId"],
          tableTo: "bookings",
          columnsTo: ["tenantId", "id"],
          onDelete: "restrict",
          onUpdate: "cascade",
        },
      },
      checkConstraint: {
        positive_booking: {
          name: "positive_booking",
          value: "`passengers`.`bookingId` > 0",
        },
      },
    },
  },
});

const constraintRows = () => [
  ...["tenantId", "bookingId"].map((COLUMN_NAME, index) => ({
    TABLE_NAME: "passengers",
    CONSTRAINT_NAME: "passenger_booking",
    CONSTRAINT_TYPE: "FOREIGN KEY",
    ENFORCED: "YES",
    COLUMN_NAME,
    ORDINAL_POSITION: index + 1,
    REFERENCED_SAME_SCHEMA: 1,
    REFERENCED_TABLE_NAME: "bookings",
    REFERENCED_COLUMN_NAME: index ? "id" : "tenantId",
    DELETE_RULE: "RESTRICT",
    UPDATE_RULE: "CASCADE",
    MATCH_OPTION: "NONE",
    CHECK_CLAUSE: null as string | null,
  })),
  {
    TABLE_NAME: "passengers",
    CONSTRAINT_NAME: "positive_booking",
    CONSTRAINT_TYPE: "CHECK",
    ENFORCED: "YES",
    COLUMN_NAME: null,
    ORDINAL_POSITION: null,
    REFERENCED_SAME_SCHEMA: null,
    REFERENCED_TABLE_NAME: null,
    REFERENCED_COLUMN_NAME: null,
    DELETE_RULE: null,
    UPDATE_RULE: null,
    MATCH_OPTION: null,
    CHECK_CLAUSE: "(`bookingId` > 0)",
  },
];

function connectionFor(rows = constraintRows()) {
  const query = vi.fn(async (sql: string) => {
    if (sql.includes("information_schema.TABLES "))
      return [
        ["passengers", "bookings"].map(TABLE_NAME => ({
          TABLE_NAME,
          TABLE_TYPE: "BASE TABLE",
          ENGINE: "InnoDB",
        })),
      ];
    if (sql.includes("information_schema.COLUMNS "))
      return [
        [
          ["bookings", "tenantId"],
          ["bookings", "id"],
          ["passengers", "tenantId"],
          ["passengers", "bookingId"],
        ].map(([TABLE_NAME, COLUMN_NAME]) => ({
          TABLE_NAME,
          COLUMN_NAME,
          COLUMN_TYPE: "int",
          IS_NULLABLE: "NO",
          COLUMN_DEFAULT: null,
          EXTRA: "",
          GENERATION_EXPRESSION: "",
        })),
      ];
    if (sql.includes("information_schema.STATISTICS "))
      return [
        [
          ...["tenantId", "id"].map(COLUMN_NAME => ({
            TABLE_NAME: "bookings",
            INDEX_NAME: "PRIMARY",
            NON_UNIQUE: 0,
            COLUMN_NAME,
          })),
          ...["tenantId", "bookingId"].map(COLUMN_NAME => ({
            TABLE_NAME: "passengers",
            INDEX_NAME: "passenger_booking_idx",
            NON_UNIQUE: 1,
            COLUMN_NAME,
          })),
        ].map(row => ({
          ...row,
          SUB_PART: null,
          COLLATION: "A",
          INDEX_TYPE: "BTREE",
          IS_VISIBLE: "YES",
          EXPRESSION: null,
        })),
      ];
    if (sql.includes("information_schema.TRIGGERS ")) return [[]];
    if (sql.includes("information_schema.TABLE_CONSTRAINTS ")) return [rows];
    throw new Error(`Unexpected contract query: ${sql}`);
  });
  return { connection: { query } as unknown as Connection, query };
}

describe("foreign-key and CHECK schema contracts", () => {
  it("accepts the real Drizzle serializer's reference and qualified CHECK format", async () => {
    const parent = mysqlTable("parent", { id: int("id").primaryKey() });
    const child = mysqlTable("child", { parentId: int("parentId") }, table => [
      foreignKey({
        name: "child_parent",
        columns: [table.parentId],
        foreignColumns: [parent.id],
      }),
      index("child_parent_idx").on(table.parentId),
      check("positive_parent", sql`${table.parentId} > 0`),
    ]);
    const { generateMySQLDrizzleJson } = createRequire(import.meta.url)(
      "drizzle-kit/api"
    ) as typeof import("drizzle-kit/api");
    const generated = await generateMySQLDrizzleJson({ parent, child });
    const contract = snapshotContract(generated);
    expect(contract.child.foreignKeys?.child_parent).toEqual({
      columns: ["parentId"],
      referencedTable: "parent",
      referencedColumns: ["id"],
      onDelete: "RESTRICT",
      onUpdate: "RESTRICT",
    });
    expect(contract.child.checks?.positive_parent).toEqual({
      expression: "`parentId` > 0",
      enforced: true,
    });
  });

  it("represents composite references, actions and enforced CHECK expressions from the snapshot", () => {
    const result = snapshotContract(snapshot()).passengers;
    expect(result.foreignKeys?.passenger_booking).toEqual({
      columns: ["tenantId", "bookingId"],
      referencedTable: "bookings",
      referencedColumns: ["tenantId", "id"],
      onDelete: "RESTRICT",
      onUpdate: "CASCADE",
    });
    expect(result.checks?.positive_booking).toEqual({
      expression: "`bookingId` > 0",
      enforced: true,
    });
  });

  it("matches the same live contract using constraint metadata, without changing application data", async () => {
    const { connection, query } = connectionFor();
    const actual = await readDatabaseContract(connection);
    expect(differences(snapshotContract(snapshot()), actual)).toEqual([]);
    expect(query.mock.calls.every(([sql]) => sql.startsWith("SELECT "))).toBe(
      true
    );
    const sql = query.mock.calls.find(([text]) =>
      text.includes("information_schema.TABLE_CONSTRAINTS ")
    )?.[0];
    expect(sql).toContain("information_schema.KEY_COLUMN_USAGE");
    expect(sql).toContain("information_schema.REFERENTIAL_CONSTRAINTS");
    expect(sql).toContain("information_schema.CHECK_CONSTRAINTS");
  });

  it("keeps metadata fingerprints stable regardless of constraint row order", async () => {
    const first = await readDatabaseContract(connectionFor().connection);
    const second = await readDatabaseContract(
      connectionFor(constraintRows().reverse()).connection
    );
    expect(JSON.stringify(second)).toEqual(JSON.stringify(first));
  });

  it.each([
    [
      "ON DELETE action",
      "foreignKeys.passenger_booking.onDelete",
      (rows: ReturnType<typeof constraintRows>) => {
        for (const row of rows.filter(r => r.CONSTRAINT_TYPE === "FOREIGN KEY"))
          row.DELETE_RULE = "CASCADE";
      },
    ],
    [
      "ON UPDATE action",
      "foreignKeys.passenger_booking.onUpdate",
      (rows: ReturnType<typeof constraintRows>) => {
        for (const row of rows.filter(r => r.CONSTRAINT_TYPE === "FOREIGN KEY"))
          row.UPDATE_RULE = "RESTRICT";
      },
    ],
    [
      "ordered reference columns",
      "foreignKeys.passenger_booking.referencedColumns",
      (rows: ReturnType<typeof constraintRows>) => {
        rows[0].REFERENCED_COLUMN_NAME = "id";
        rows[1].REFERENCED_COLUMN_NAME = "tenantId";
      },
    ],
    [
      "CHECK expression",
      "checks.positive_booking.expression",
      (rows: ReturnType<typeof constraintRows>) => {
        rows[2].CHECK_CLAUSE = "(`bookingId` >= 0)";
      },
    ],
    [
      "CHECK enforcement",
      "checks.positive_booking.enforced",
      (rows: ReturnType<typeof constraintRows>) => {
        rows[2].ENFORCED = "NO";
      },
    ],
  ] as const)("detects drift in %s", async (_label, path, mutate) => {
    const rows = constraintRows();
    mutate(rows);
    const actual = await readDatabaseContract(connectionFor(rows).connection);
    expect(
      differences(snapshotContract(snapshot()), actual).some(d =>
        d.includes(path)
      )
    ).toBe(true);
  });

  it("preserves CHECK literal content while normalizing outer parentheses and local qualification", () => {
    const value = snapshot();
    value.tables.passengers.checkConstraint!.positive_booking.value =
      "(( `passengers`.`bookingId` > 0 AND 'A  B' <> '`passengers`.`bookingId`' ))";
    const original = snapshotContract(value);
    value.tables.passengers.checkConstraint!.positive_booking.value =
      "`passengers`.`bookingId` > 0 AND 'A B' <> '`passengers`.`bookingId`'";
    const changed = snapshotContract(value);
    expect(original.passengers.checks?.positive_booking.expression).toBe(
      "`bookingId` > 0 AND 'A  B' <> '`passengers`.`bookingId`'"
    );
    expect(differences(original, changed)).toHaveLength(1);
  });

  it.each(["cross-schema", "missing reference metadata", "missing ordinal"])(
    "refuses unsupported %s instead of silently omitting the reference",
    async kind => {
      const rows = constraintRows();
      if (kind === "cross-schema") rows[0].REFERENCED_SAME_SCHEMA = 0;
      else if (kind === "missing reference metadata")
        rows[0].REFERENCED_COLUMN_NAME = null;
      else rows[0].ORDINAL_POSITION = 3;
      await expect(
        readDatabaseContract(connectionFor(rows).connection)
      ).rejects.toThrow("UNSUPPORTED_DATABASE_FOREIGN_KEY");
    }
  );

  it("does not add empty constraint properties to existing schema fingerprints", () => {
    const value = snapshot();
    value.tables.passengers.foreignKeys = {};
    value.tables.passengers.checkConstraint = {};
    const contract = snapshotContract(value);
    expect(Object.keys(contract.passengers)).toEqual(["columns", "indexes"]);
  });

  it.each(["added", "changed", "removed", "new table"])(
    "preserves the migration review gate when constraints are %s",
    async change => {
      const target = snapshotContract(snapshot());
      let before = structuredClone(target);
      const after = structuredClone(target);
      if (change === "added") delete before.passengers.foreignKeys;
      else if (change === "removed") delete after.passengers.checks;
      else if (change === "changed")
        after.passengers.foreignKeys!.passenger_booking.onDelete = "CASCADE";
      else before = {};
      const query = vi.fn();
      await expect(
        assertDataCompatible({ query } as unknown as Connection, before, after)
      ).rejects.toThrow("MIGRATION_CONSTRAINT_REVIEW_REQUIRED");
      expect(query).not.toHaveBeenCalled();
    }
  );

  it("allows read verification when constraints have not changed", async () => {
    const target = snapshotContract(snapshot());
    const query = vi.fn();
    await expect(
      assertDataCompatible(
        { query } as unknown as Connection,
        target,
        structuredClone(target)
      )
    ).resolves.toBeUndefined();
    expect(query).not.toHaveBeenCalled();
  });
});
