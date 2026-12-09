import { createHash } from "node:crypto";
import type { SQLInputValue } from "node:sqlite";
import { getTableColumns, SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql-proxy";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { warehouseExports } from "../../drizzle/schema";
import { authorityRelationalFixture } from "../__tests__/helpers/authority-relational-fixture";

const state = vi.hoisted(() => ({
  db: null as unknown,
  days: vi.fn(),
  lineage: vi.fn(),
}));
vi.mock("../db", () => ({ getDb: () => state.db }));
vi.mock("./financial-reporting.service", () => ({
  getFinancialDays: state.days,
}));
vi.mock("./lineage.service", () => ({
  emitLineageEvent: state.lineage,
  exportRunId: (id: number) => `synthetic-export-${id}`,
}));
import {
  createExportJob,
  getExportDownloadUrl,
  getExportJobById,
  readExportContent,
} from "./data-warehouse.service";

const dateRange = {
  startDate: new Date("2030-01-01T00:00:00.000Z"),
  endDate: new Date("2030-01-02T00:00:00.000Z"),
};
const requestKey = "synthetic-export-request";
let fixture: ReturnType<typeof authorityRelationalFixture>;
let databaseNow: number;
let executed: string[];
let beforeExecute: ((query: string) => Promise<void>) | undefined;

function timestamp(ms: number) {
  return new Date(ms).toISOString().replace("T", " ").replace(/Z$/, "");
}

function day(amount: number) {
  return {
    date: "2030-01-01",
    currency: "SAR",
    amountUnit: "minor",
    billedAmount: amount,
    collectedAmount: amount,
    refundedAmount: 0,
    netCollectedAmount: amount,
    bookings: 1,
    unreconciledBookings: 0,
    unclassifiedEntries: 0,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function pauseFirstExport() {
  const started = deferred<void>();
  const result = deferred<ReturnType<typeof day>[]>();
  state.days.mockImplementationOnce(async () => {
    started.resolve();
    return result.promise;
  });
  return { started: started.promise, result };
}

function create(key = requestKey) {
  return createExportJob(
    "revenue",
    dateRange,
    "json",
    7,
    false,
    undefined,
    key
  );
}

function stored() {
  return fixture.sqlite.prepare("SELECT * FROM warehouse_exports").get() as {
    id: number;
    status: string;
    attemptToken: string | null;
    attemptLeaseUntil: string | null;
    content: string | null;
    checksum: string | null;
    fileSize: number;
    errorMessage: string | null;
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  // Deliberately separate application and database clocks.
  vi.setSystemTime(new Date("2040-01-01T00:00:00.000Z"));
  databaseNow = Date.parse("2030-01-02T12:00:00.000Z");
  state.days.mockReset().mockResolvedValue([day(200)]);
  state.lineage.mockReset().mockResolvedValue(true);
  fixture = authorityRelationalFixture([warehouseExports]);
  fixture.sqlite.exec(
    "CREATE UNIQUE INDEX warehouse_export_request ON warehouse_exports(requestKey)"
  );
  fixture.sqlite.function("warehouse_now", () => timestamp(databaseNow));
  fixture.sqlite.function("warehouse_lease", seconds =>
    timestamp(databaseNow + Number(seconds) * 1000)
  );
  const defaults = new Map(
    Object.values(getTableColumns(warehouseExports)).map(column => {
      const value = column.default;
      const expression =
        value instanceof SQL
          ? "warehouse_now()"
          : typeof value === "number"
            ? String(value)
            : typeof value === "string"
              ? `'${value.replaceAll("'", "''")}'`
              : "NULL";
      return [column.name, expression];
    })
  );
  executed = [];
  beforeExecute = undefined;
  // Execute the service's actual MySQL predicates and updates. Only dialect
  // spelling for DB time, DEFAULT values and the no-op insert conflict changes.
  // SQLite serializes these individual statements; this is not MySQL lock,
  // native migration, replica or real multi-process qualification.
  state.db = drizzle(async (query, params, method) => {
    executed.push(query);
    await beforeExecute?.(query);
    let executable = query
      .replace(
        /TIMESTAMPADD\(SECOND, \?, CURRENT_TIMESTAMP\(3\)\)/gi,
        "warehouse_lease(?)"
      )
      .replace(/CURRENT_TIMESTAMP\(3\)/gi, "warehouse_now()");
    executable = executable.replace(
      /^insert into `warehouse_exports` \(([^)]+)\) values \(([^)]+)\)/i,
      (_match, names: string, values: string) => {
        const columns = names
          .split(",")
          .map(name => name.trim().replaceAll("`", ""));
        const cells = values
          .split(",")
          .map((value, index) =>
            value.trim().toLowerCase() === "default"
              ? (defaults.get(columns[index]) ?? "NULL")
              : value
          );
        return `insert into warehouse_exports (${names}) values (${cells.join(",")})`;
      }
    );
    executable = executable.replace(
      /on duplicate key update .+$/i,
      "on conflict(requestKey) do nothing"
    );
    const statement = fixture.sqlite.prepare(executable);
    const bound = params.map(value =>
      value instanceof Date ? timestamp(value.getTime()) : value
    ) as SQLInputValue[];
    if (method === "all") {
      statement.setReturnArrays(true);
      return { rows: statement.all(...bound) as unknown as unknown[][] };
    }
    const result = statement.run(...bound);
    return {
      rows: [
        {
          insertId: Number(result.lastInsertRowid),
          affectedRows: Number(result.changes),
        },
      ],
    };
  });
});

afterEach(() => {
  state.db = null;
  fixture.close();
  vi.useRealTimers();
});

describe("warehouse export attempt ownership over relational SQL", () => {
  it("publishes content, checksum, metadata and completion atomically using the database clock", async () => {
    const job = await create();
    const row = stored();
    expect(job.status).toBe("completed");
    expect(job.completedAt?.toISOString()).toBe("2030-01-02T12:00:00.000Z");
    expect(row.checksum).toBe(
      createHash("sha256").update(row.content!).digest("hex")
    );
    expect(row.fileSize).toBe(Buffer.byteLength(row.content!));
    expect(row.attemptToken).toBeNull();
    expect(row.attemptLeaseUntil).toBeNull();
    expect(job).not.toHaveProperty("attemptToken");
    expect(job).not.toHaveProperty("attemptLeaseUntil");
    const publications = executed.filter(
      query =>
        query.startsWith("update `warehouse_exports`") &&
        query.includes("`content` =")
    );
    expect(publications).toHaveLength(1);
    expect(publications[0]).toContain("`checksum` =");
    expect(publications[0]).toContain("`status` =");
    expect(publications[0]).toContain("`attemptToken` =");
    expect(await getExportDownloadUrl(job.id)).toBe(
      `/api/data-warehouse/download/${job.id}`
    );
    expect((await readExportContent(job.id)).content).toBe(row.content);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("returns the in-flight job to an overlapping request without executing another export", async () => {
    const held = pauseFirstExport();
    const first = create();
    await held.started;
    const token = stored().attemptToken;
    const overlap = await create();
    const callsBeforeRelease = state.days.mock.calls.length;
    const contentBeforeRelease = stored().content;
    held.result.resolve([day(100)]);
    const finished = await first;

    expect(overlap.status).toBe("processing");
    expect(callsBeforeRelease).toBe(1);
    expect(contentBeforeRelease).toBeNull();
    expect(token).toMatch(/^[a-f0-9-]{36}$/);
    expect(finished.id).toBe(overlap.id);
    expect(finished.status).toBe("completed");
    expect(fixture.rows(warehouseExports)).toHaveLength(1);
    expect(state.lineage.mock.calls.map(([event]) => event.eventType)).toEqual([
      "START",
      "COMPLETE",
    ]);
  });

  it("allows only one claimant when simultaneous callers both observe a pending job", async () => {
    const bothAtClaim = deferred<void>();
    const releaseClaims = deferred<void>();
    let claims = 0;
    beforeExecute = async query => {
      if (!query.startsWith("update `warehouse_exports` set `status` ="))
        return;
      claims += 1;
      if (claims === 2) bothAtClaim.resolve();
      await releaseClaims.promise;
    };
    const held = pauseFirstExport();
    const first = create();
    const second = create();
    await bothAtClaim.promise;
    beforeExecute = undefined;
    releaseClaims.resolve();
    await held.started;
    const overlap = await Promise.race([first, second]);
    const callsBeforeRelease = state.days.mock.calls.length;
    held.result.resolve([day(100)]);
    const finished = await Promise.all([first, second]);

    expect(claims).toBe(2);
    expect(overlap.status).toBe("processing");
    expect(callsBeforeRelease).toBe(1);
    expect(finished.map(job => job.id)).toEqual([overlap.id, overlap.id]);
    expect(stored().status).toBe("completed");
    expect(fixture.rows(warehouseExports)).toHaveLength(1);
  });

  it.each(["success", "failure"] as const)(
    "prevents an expired worker's late %s from replacing a newer owner's artifact",
    async outcome => {
      const held = pauseFirstExport();
      const first = create();
      await held.started;
      databaseNow += 16 * 60_000;
      const successor = await create();
      const published = { ...stored() };
      if (outcome === "success") held.result.resolve([day(100)]);
      else held.result.reject(new Error("synthetic old worker failure"));
      const stale = await first;

      expect(successor.status).toBe("completed");
      expect(stale.status).toBe("completed");
      expect(stored()).toEqual(published);
      expect(stored().content).toContain("200");
      expect(
        state.lineage.mock.calls.filter(
          ([event]) => event.eventType === "COMPLETE"
        )
      ).toHaveLength(1);
      expect(
        state.lineage.mock.calls.filter(([event]) => event.eventType === "FAIL")
      ).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
    }
  );

  it("refuses publication at the lease boundary even without a successor, then permits a fresh retry", async () => {
    const held = pauseFirstExport();
    const first = create();
    await held.started;
    databaseNow += 15 * 60_000;
    held.result.resolve([day(100)]);
    const expired = await first;
    const beforeRetry = { ...stored() };
    const download = await getExportDownloadUrl(expired.id);
    const retried = await create();

    expect(expired.status).toBe("processing");
    expect(beforeRetry.content).toBeNull();
    expect(beforeRetry.checksum).toBeNull();
    expect(download).toBeNull();
    expect(retried.status).toBe("completed");
    expect(stored().content).toContain("200");
  });

  it("renews only an unexpired claim from database time and clears the timer after completion", async () => {
    const held = pauseFirstExport();
    const first = create();
    await held.started;
    const original = { ...stored() };
    databaseNow += 30_000;
    await vi.advanceTimersByTimeAsync(30_000);
    const renewed = { ...stored() };
    held.result.resolve([day(100)]);
    await first;

    expect(original.attemptLeaseUntil).toBe("2030-01-02 12:15:00.000");
    expect(renewed.attemptLeaseUntil).toBe("2030-01-02 12:15:30.000");
    expect(renewed.attemptToken).toBe(original.attemptToken);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not resurrect an expired lease when a delayed heartbeat fires", async () => {
    const held = pauseFirstExport();
    const first = create();
    await held.started;
    const expiry = stored().attemptLeaseUntil;
    databaseNow += 16 * 60_000;
    await vi.advanceTimersByTimeAsync(30_000);
    const afterHeartbeat = stored().attemptLeaseUntil;
    held.result.resolve([day(100)]);
    const result = await first;

    expect(afterHeartbeat).toBe(expiry);
    expect(result.status).toBe("processing");
    expect(stored().content).toBeNull();
  });

  it("keeps legacy processing rows without fenced ownership untouched", async () => {
    fixture.insert(warehouseExports, {
      id: 1,
      exportType: "revenue",
      dateRangeStart: timestamp(dateRange.startDate.getTime()),
      dateRangeEnd: timestamp(dateRange.endDate.getTime()),
      format: "json",
      status: "processing",
      createdBy: 7,
      requestKey,
    });
    const before = { ...stored() };
    const job = await create();

    expect(job.status).toBe("processing");
    expect(stored()).toEqual(before);
    expect(state.days).not.toHaveBeenCalled();
    expect(state.lineage).not.toHaveBeenCalled();
  });

  it("retries a failed job with the persisted date range and same job identity", async () => {
    state.days.mockRejectedValueOnce(
      new Error("synthetic retryable read failure")
    );
    const failed = await create();
    const failedRow = { ...stored() };
    const retried = await createExportJob(
      "revenue",
      {
        startDate: new Date("2030-01-03T00:00:00Z"),
        endDate: new Date("2030-01-04T00:00:00Z"),
      },
      "json",
      7,
      false,
      undefined,
      requestKey
    );

    expect(failed.status).toBe("failed");
    expect(failedRow.attemptToken).toBeNull();
    expect(failedRow.attemptLeaseUntil).toBeNull();
    expect(retried.status).toBe("completed");
    expect(retried.id).toBe(failed.id);
    expect(state.days).toHaveBeenLastCalledWith(dateRange);
    expect(retried.dateRangeEnd).toEqual(dateRange.endDate);
    expect(stored().errorMessage).toBeNull();
  });

  it.each(["START", "COMPLETE"])(
    "does not turn a valid export into a failed artifact when %s lineage throws",
    async stage => {
      state.lineage.mockImplementation(async event => {
        if (event.eventType === stage)
          throw new Error("synthetic lineage outage");
        return true;
      });
      const job = await create();
      expect(job.status).toBe("completed");
      expect((await getExportJobById(job.id))?.status).toBe("completed");
      expect((await readExportContent(job.id)).checksum).toBe(
        stored().checksum
      );
      expect(
        state.lineage.mock.calls.filter(([event]) => event.eventType === "FAIL")
      ).toHaveLength(0);
    }
  );

  it("does not treat a false lineage receipt as export failure", async () => {
    state.lineage.mockResolvedValue(false);
    expect((await create()).status).toBe("completed");
  });

  it.each([
    { type: "revenue" as const, format: "json" as const, owner: 8 },
    { type: "flights" as const, format: "json" as const, owner: 7 },
    { type: "revenue" as const, format: "csv" as const, owner: 7 },
  ])(
    "rejects request-key reuse with a different owner/type/format: %j",
    async ({ type, format, owner }) => {
      await create();
      const before = { ...stored() };
      await expect(
        createExportJob(
          type,
          dateRange,
          format,
          owner,
          false,
          undefined,
          requestKey
        )
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(stored()).toEqual(before);
      expect(state.days).toHaveBeenCalledTimes(1);
    }
  );
});
