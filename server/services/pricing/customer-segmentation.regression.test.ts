import { beforeEach, describe, expect, it, vi } from "vitest";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import type { SQL } from "drizzle-orm";
import {
  bookings,
  customerSegmentAssignments,
  customerSegments,
  users,
} from "../../../drizzle/schema";
import { getDb } from "../../db";
import { cacheService } from "../cache.service";
import {
  getCustomerProfile,
  runBulkSegmentation,
  upsertSegment,
} from "./customer-segmentation.service";

vi.mock("../../db", () => ({ getDb: vi.fn() }));
vi.mock("../cache.service", () => ({
  cacheService: { get: vi.fn(), set: vi.fn() },
}));

type Segment = typeof customerSegments.$inferSelect;

function segment(overrides: Partial<Segment> = {}): Segment {
  return {
    id: 1,
    name: "Regular traveller",
    nameAr: null,
    description: null,
    segmentType: "frequency",
    criteria: JSON.stringify({ minBookings: 0 }),
    priceMultiplier: "0.9000",
    maxDiscount: "0.3000",
    priorityAccess: false,
    memberCount: 0,
    isActive: true,
    createdBy: null,
    createdAt: new Date("2026-01-01"),
    updatedAt: new Date("2026-01-01"),
    ...overrides,
  };
}

// Only the database/cache boundaries are replaced. The exported service,
// criteria evaluation, profile construction and Drizzle expressions are real.
function databaseFixture() {
  const dialect = new MySqlDialect();
  type Assignment = typeof customerSegmentAssignments.$inferSelect;
  const state = {
    rules: [segment()],
    userIds: [1],
    bookingReads: [] as number[],
    failedUsers: new Set<number>(),
    failedSegments: new Set<number>(),
    failedRecounts: new Set<number>(),
    assignments: new Map<string, Assignment>(),
    membershipCountReads: [] as number[],
    countStatements: [] as string[],
    ruleGuardReads: 0,
    lockQueries: [] as string[],
    userQueries: [] as { sql: string; limit: number | undefined }[],
    onBookingRead: undefined as
      ((userId: number) => void | Promise<void>) | undefined,
    onRuleGuard: undefined as (() => void) | undefined,
  };

  const findMany = vi.fn(async () =>
    state.rules.filter(rule => rule.isActive).map(rule => ({ ...rule }))
  );
  let transactionTail: Promise<void> = Promise.resolve();

  const db = {
    query: { customerSegments: { findMany } },
    select: vi.fn((selection?: Record<string, unknown>) => {
      let table: unknown;
      let condition: SQL | undefined;
      let ordering: SQL[] = [];
      let limit: number | undefined;
      let lock: string | undefined;

      async function execute(): Promise<unknown[]> {
        const query = condition
          ? dialect.sqlToQuery(condition)
          : { sql: "", params: [] };

        if (table === users) {
          if (lock) {
            state.lockQueries.push(lock);
            return state.userIds
              .filter(id => id === Number(query.params[0]))
              .map(id => ({ id }));
          }
          state.userQueries.push({ sql: query.sql, limit });
          let ids = [...state.userIds];
          let parameter = 0;
          if (query.sql.includes(" > ?")) {
            const after = Number(query.params[parameter++]);
            ids = ids.filter(id => id > after);
          }
          if (query.sql.includes(" <= ?")) {
            const through = Number(query.params[parameter]);
            ids = ids.filter(id => id <= through);
          }
          if (ordering.length > 0) {
            const descending = dialect
              .sqlToQuery(ordering[0])
              .sql.includes("desc");
            ids.sort((a, b) => (descending ? b - a : a - b));
          }
          return ids.slice(0, limit).map(id => ({ id }));
        }

        if (table === bookings) {
          const userId = Number(query.params[0]);
          state.bookingReads.push(userId);
          await state.onBookingRead?.(userId);
          if (state.failedUsers.has(userId))
            throw new Error("Customer read failed");
          return [];
        }

        if (table === customerSegments) {
          state.ruleGuardReads++;
          state.lockQueries.push(lock ?? "unlocked rules");
          state.onRuleGuard?.();
          return state.rules
            .filter(rule => rule.isActive)
            .map(rule => ({ ...rule }));
        }

        if (table === customerSegmentAssignments) {
          if (selection?.cnt) {
            const segmentId = Number(query.params[0]);
            state.membershipCountReads.push(segmentId);
            return [
              {
                cnt: [...state.assignments.values()].filter(
                  row => row.segmentId === segmentId && row.isActive
                ).length,
              },
            ];
          }
          const userId = Number(query.params[0]);
          return [...state.assignments.values()]
            .filter(
              row =>
                row.userId === userId &&
                (!query.sql.includes("isActive") || row.isActive)
            )
            .map(row => ({ ...row }));
        }
        throw new Error("Unexpected table in fixture");
      }

      const builder = {
        from(value: unknown) {
          table = value;
          return builder;
        },
        leftJoin() {
          return builder;
        },
        where(value: SQL | undefined) {
          condition = value;
          return builder;
        },
        orderBy(...values: SQL[]) {
          ordering = values;
          return builder;
        },
        limit(value: number) {
          limit = value;
          return builder;
        },
        for(value: string) {
          lock = value;
          return builder;
        },
        then(
          resolve: (rows: unknown[]) => unknown,
          reject: (error: unknown) => unknown
        ) {
          return execute().then(resolve, reject);
        },
      };
      return builder;
    }),
    insert: vi.fn(() => ({
      values: vi.fn(
        (value: {
          userId: number;
          segmentId: number;
          score: string;
          behaviorSnapshot: string;
          isActive: boolean;
        }) => ({
          onDuplicateKeyUpdate: vi.fn(
            async ({ set }: { set: Partial<Assignment> }) => {
              if (state.failedSegments.has(value.segmentId))
                throw new Error("Assignment persistence failed");
              const key = `${value.userId}:${value.segmentId}`;
              const previous = state.assignments.get(key);
              const row = previous
                ? { ...previous, ...set }
                : {
                    id: state.assignments.size + 1,
                    ...value,
                    assignedAt: new Date(),
                    expiresAt: null,
                  };
              row.score = Number(row.score).toFixed(4);
              state.assignments.set(key, row);
            }
          ),
        })
      ),
    })),
    update: vi.fn((table: unknown) => ({
      set: (values: Record<string, unknown>) => ({
        where: async (condition: SQL) => {
          const query = dialect.sqlToQuery(condition);
          const id = Number(query.params[0]);
          if (table === customerSegmentAssignments) {
            const retainedIds = query.sql.includes("not in")
              ? query.params.slice(2).map(Number)
              : [];
            for (const row of state.assignments.values()) {
              if (
                row.userId === id &&
                row.isActive &&
                !retainedIds.includes(row.segmentId)
              ) {
                Object.assign(row, values);
              }
            }
            return;
          }
          const rule = state.rules.find(item => item.id === id);
          if (!rule) return;
          if (
            typeof values.memberCount === "object" &&
            values.memberCount !== null
          ) {
            if (state.failedRecounts.has(id))
              throw new Error("Member recount failed");
            state.countStatements.push(
              dialect.sqlToQuery(values.memberCount as SQL).sql
            );
            state.membershipCountReads.push(id);
            rule.memberCount = [...state.assignments.values()].filter(
              row => row.segmentId === id && row.isActive
            ).length;
            rule.updatedAt = new Date();
          } else {
            Object.assign(rule, values, { updatedAt: new Date() });
          }
        },
      }),
    })),
    transaction: vi.fn(<T>(work: (tx: unknown) => Promise<T>): Promise<T> => {
      // A transactional boundary fixture, not a MySQL concurrency proof.
      const result = transactionTail.then(async () => {
        const before = new Map(
          [...state.assignments].map(([key, row]) => [key, { ...row }])
        );
        try {
          return await work(db);
        } catch (error) {
          state.assignments = before;
          throw error;
        }
      });
      transactionTail = result.then(
        () => undefined,
        () => undefined
      );
      return result;
    }),
  };
  vi.mocked(getDb).mockResolvedValue(
    db as unknown as NonNullable<Awaited<ReturnType<typeof getDb>>>
  );
  return { state, findMany, db };
}

beforeEach(() => {
  vi.resetAllMocks();
  const entries = new Map<string, unknown>();
  vi.mocked(cacheService.get).mockImplementation(
    async <T>(key: string) => (entries.get(key) as T | undefined) ?? null
  );
  vi.mocked(cacheService.set).mockImplementation(async (key, value) => {
    entries.set(key, value);
  });
});

describe("customer segmentation with authoritative rule snapshots", () => {
  it("persists a changed segment type and reflects it in the customer profile", async () => {
    databaseFixture();
    expect((await getCustomerProfile(1)).segments[0].segmentType).toBe(
      "frequency"
    );

    await upsertSegment({
      id: 1,
      name: "Premium traveller",
      segmentType: "premium",
      criteria: { minBookings: 0 },
      priceMultiplier: 0.9,
      maxDiscount: 0.3,
    });

    expect((await getCustomerProfile(1)).segments[0]).toMatchObject({
      segmentType: "premium",
      segmentName: "Premium traveller",
    });
  });

  it("uses an updated segment multiplier before the old profile TTL expires", async () => {
    const { state } = databaseFixture();
    expect((await getCustomerProfile(1)).pricingAdjustment).toBe(0.9);

    await upsertSegment({
      id: 1,
      name: state.rules[0].name,
      segmentType: "frequency",
      criteria: { minBookings: 0 },
      priceMultiplier: 1.05,
      maxDiscount: 0.3,
    });

    expect((await getCustomerProfile(1)).pricingAdjustment).toBe(1.05);
    expect(state.bookingReads).toEqual([1, 1]);
  });

  it.each(["criteria", "deactivation", "deletion", "insertion"] as const)(
    "does not reuse a profile after an authoritative %s change",
    async change => {
      const { state } = databaseFixture();
      expect((await getCustomerProfile(1)).segments).toHaveLength(1);

      if (change === "criteria") {
        state.rules[0].criteria = JSON.stringify({ minBookings: 10 });
      } else if (change === "deactivation") {
        state.rules[0].isActive = false;
      } else if (change === "deletion") {
        state.rules = [];
      } else {
        state.rules.push(
          segment({ id: 2, name: "New rule", priceMultiplier: "1.0000" })
        );
      }

      const profile = await getCustomerProfile(1);
      expect(profile.segments).toHaveLength(change === "insertion" ? 2 : 0);
      expect(state.bookingReads).toEqual([1, 1]);
    }
  );

  it("keeps cached profiles for equivalent rule order, JSON key order and bookkeeping updates", async () => {
    const { state, findMany } = databaseFixture();
    state.rules = [
      segment({ criteria: '{"minBookings":0,"metadata":{"a":1,"b":2}}' }),
      segment({ id: 2, name: "Second rule", priceMultiplier: "1.0000" }),
    ];
    const first = await getCustomerProfile(1);
    state.rules[0].criteria = '{"metadata":{"b":2,"a":1},"minBookings":0}';
    state.rules[0].memberCount = 999;
    state.rules[0].updatedAt = new Date("2026-12-09");
    state.rules.reverse();

    expect(await getCustomerProfile(1)).toEqual(first);
    expect(state.bookingReads).toEqual([1]);
    expect(findMany).toHaveBeenCalledTimes(2);
  });

  it("retries a changed snapshot before persisting or caching a profile", async () => {
    const { state } = databaseFixture();
    state.onBookingRead = () => {
      state.rules[0].priceMultiplier = "1.0500";
      state.onBookingRead = undefined;
    };

    expect((await getCustomerProfile(1)).pricingAdjustment).toBe(1.05);
    expect((await getCustomerProfile(1)).pricingAdjustment).toBe(1.05);
    expect(state.ruleGuardReads).toBe(3);
  });

  it("does not cache a database-outage default across recovery", async () => {
    vi.mocked(getDb).mockResolvedValue(null);
    expect(await getCustomerProfile(1)).toMatchObject({
      userId: 1,
      segments: [],
      pricingAdjustment: 1,
      metrics: { totalBookings: 0 },
    });
    await expect(runBulkSegmentation()).rejects.toThrow(
      "Database not available"
    );

    databaseFixture();
    expect((await getCustomerProfile(1)).pricingAdjustment).toBe(0.9);
  });
});

describe("durable customer segment membership", () => {
  it("reconciles an earlier cached profile after rules change from A to B and back to A", async () => {
    const { state } = databaseFixture();
    const first = await getCustomerProfile(1);
    const firstSnapshot = state.assignments.get("1:1")?.behaviorSnapshot;
    state.rules[0].criteria = JSON.stringify({ minBookings: 10 });
    expect((await getCustomerProfile(1)).segments).toEqual([]);
    expect(state.assignments.get("1:1")?.isActive).toBe(false);

    state.rules[0].criteria = JSON.stringify({ minBookings: 0 });
    expect(await getCustomerProfile(1)).toEqual(first);
    expect(state.assignments.get("1:1")?.isActive).toBe(true);
    expect(state.assignments.get("1:1")?.behaviorSnapshot).toBe(firstSnapshot);
    expect(state.rules[0].memberCount).toBe(1);
    expect(state.bookingReads).toEqual([1, 1]);
  });

  it("refuses to create memberships for a missing customer", async () => {
    const { state } = databaseFixture();
    state.userIds = [];

    await expect(getCustomerProfile(1)).rejects.toThrow("Customer not found");
    expect(state.assignments.size).toBe(0);
    expect(state.ruleGuardReads).toBe(0);
    expect(cacheService.set).not.toHaveBeenCalled();
  });

  it("deactivates former memberships without deleting their history and recounts inactive definitions", async () => {
    const { state } = databaseFixture();
    state.rules.push(segment({ id: 7, isActive: false, memberCount: 1 }));
    const historical = {
      id: 70,
      userId: 1,
      segmentId: 7,
      score: "0.5000",
      behaviorSnapshot: '{"prior":"snapshot"}',
      assignedAt: new Date("2026-01-02"),
      expiresAt: null,
      isActive: true,
    };
    state.assignments.set("1:7", { ...historical });

    await getCustomerProfile(1);

    expect(state.assignments.get("1:7")).toEqual({
      ...historical,
      isActive: false,
    });
    expect(state.assignments.get("1:1")?.isActive).toBe(true);
    expect(state.rules.find(rule => rule.id === 7)?.memberCount).toBe(0);
    expect(state.rules.find(rule => rule.id === 1)?.memberCount).toBe(1);
    expect(new Set(state.membershipCountReads)).toEqual(new Set([1, 7]));
    expect(
      state.countStatements.every(
        statement =>
          statement.includes("select count(*)") &&
          statement.includes("customer_segment_assignments")
      )
    ).toBe(true);
  });

  it("rolls back deactivation when a replacement assignment cannot be saved", async () => {
    const { state } = databaseFixture();
    state.assignments.set("1:7", {
      id: 70,
      userId: 1,
      segmentId: 7,
      score: "0.5000",
      behaviorSnapshot: '{"prior":"snapshot"}',
      assignedAt: new Date("2026-01-02"),
      expiresAt: null,
      isActive: true,
    });
    state.failedSegments.add(1);

    await expect(getCustomerProfile(1)).rejects.toThrow(
      "Assignment persistence failed"
    );
    expect(state.assignments.get("1:7")?.isActive).toBe(true);
    expect(state.assignments.has("1:1")).toBe(false);
    expect(cacheService.set).not.toHaveBeenCalled();
  });

  it("validates durable membership on cache hits and does not hide a repair failure", async () => {
    const { state } = databaseFixture();
    await getCustomerProfile(1);
    const stored = state.assignments.get("1:1")!;
    stored.behaviorSnapshot = '{"older":"rules"}';
    state.failedSegments.add(1);

    await expect(getCustomerProfile(1)).rejects.toThrow(
      "Assignment persistence failed"
    );
    expect(state.assignments.get("1:1")?.behaviorSnapshot).toBe(
      '{"older":"rules"}'
    );

    state.failedSegments.clear();
    expect((await getCustomerProfile(1)).pricingAdjustment).toBe(0.9);
    expect(
      JSON.parse(state.assignments.get("1:1")!.behaviorSnapshot!)
    ).toHaveProperty("rulesDigest");
    expect(state.bookingReads).toEqual([1]);
  });

  it("repairs former and current member counts after a failed recount, including on a cache hit", async () => {
    const { state } = databaseFixture();
    await getCustomerProfile(1);
    state.rules.push(segment({ id: 7, isActive: false, memberCount: 1 }));
    state.assignments.set("1:7", {
      id: 70,
      userId: 1,
      segmentId: 7,
      score: "0.5000",
      behaviorSnapshot: '{"prior":"snapshot"}',
      assignedAt: new Date("2026-01-02"),
      expiresAt: null,
      isActive: true,
    });
    state.failedRecounts.add(7);

    await expect(getCustomerProfile(1)).rejects.toThrow(
      "Member recount failed"
    );
    expect(state.assignments.get("1:7")?.isActive).toBe(false);
    expect(state.rules.find(rule => rule.id === 7)?.memberCount).toBe(1);

    state.failedRecounts.clear();
    state.rules[0].memberCount = 99;
    await getCustomerProfile(1);

    expect(state.rules[0].memberCount).toBe(1);
    expect(state.rules.find(rule => rule.id === 7)?.memberCount).toBe(0);
    expect(state.bookingReads).toEqual([1]);
  });

  it("prevents an older paused worker from overwriting the newer profile and membership", async () => {
    const { state } = databaseFixture();
    let resumeOld!: () => void;
    let announcePaused!: () => void;
    const paused = new Promise<void>(resolve => {
      announcePaused = resolve;
    });
    const resume = new Promise<void>(resolve => {
      resumeOld = resolve;
    });
    state.onBookingRead = async () => {
      state.onBookingRead = undefined;
      announcePaused();
      await resume;
    };
    const older = getCustomerProfile(1);
    await paused;
    state.rules[0].priceMultiplier = "1.0500";

    const newer = await getCustomerProfile(1);
    const acceptedSnapshot = state.assignments.get("1:1")?.behaviorSnapshot;
    resumeOld();
    const resumed = await older;

    expect(newer.pricingAdjustment).toBe(1.05);
    expect(resumed).toEqual(newer);
    expect(state.assignments.get("1:1")?.behaviorSnapshot).toBe(
      acceptedSnapshot
    );
    expect((await getCustomerProfile(1)).pricingAdjustment).toBe(1.05);
    expect(state.lockQueries.filter(lock => lock === "update")).toHaveLength(4);
    expect(state.lockQueries.filter(lock => lock === "share")).toHaveLength(4);
  });

  it("limits retries when authoritative rules keep changing and leaves no cached or durable success", async () => {
    const { state, db } = databaseFixture();
    state.onRuleGuard = () => {
      state.rules[0].name += " updated";
    };

    await expect(getCustomerProfile(1)).rejects.toThrow(
      "definitions kept changing"
    );
    expect(db.transaction).toHaveBeenCalledTimes(3);
    expect(state.assignments.size).toBe(0);
    expect(cacheService.set).not.toHaveBeenCalled();
  });
});

describe("bounded bulk customer segmentation", () => {
  it("counts a customer deleted after paging as an error without creating orphan memberships", async () => {
    const { state } = databaseFixture();
    state.userIds = [1, 2];
    state.onBookingRead = userId => {
      if (userId === 2) state.userIds = [1];
    };

    expect(await runBulkSegmentation()).toEqual({
      processed: 1,
      segmented: 1,
      errors: 1,
    });
    expect([...state.assignments.values()].map(row => row.userId)).toEqual([1]);
  });

  it("pages sparse IDs, shares a rule snapshot and isolates a failed customer with bounded concurrency", async () => {
    const { state, findMany } = databaseFixture();
    state.userIds = Array.from({ length: 251 }, (_, index) => 2 + index * 3);
    const originalIds = [...state.userIds];
    state.failedUsers.add(originalIds[110]);
    state.onBookingRead = () => {
      state.userIds.push(99999);
      state.onBookingRead = undefined;
    };
    let active = 0;
    let maximumActive = 0;
    vi.mocked(cacheService.get).mockImplementation(async () => {
      active++;
      maximumActive = Math.max(maximumActive, active);
      await new Promise<void>(resolve => setImmediate(resolve));
      active--;
      return null;
    });

    expect(await runBulkSegmentation()).toEqual({
      processed: 250,
      segmented: 250,
      errors: 1,
    });
    expect([...state.bookingReads].sort((a, b) => a - b)).toEqual(originalIds);
    expect(new Set(state.bookingReads).size).toBe(originalIds.length);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(state.ruleGuardReads).toBe(250);
    expect(state.membershipCountReads).toEqual([1]);
    expect(state.rules[0].memberCount).toBe(250);
    expect(state.userQueries.length).toBeGreaterThan(1);
    expect(
      state.userQueries.every(
        query => query.limit !== undefined && query.limit <= 100
      )
    ).toBe(true);
    expect(state.userQueries.some(query => query.sql.includes(" > ?"))).toBe(
      true
    );
    expect(maximumActive).toBeGreaterThan(1);
    expect(maximumActive).toBeLessThanOrEqual(5);
  });

  it("returns empty counts when no users exist", async () => {
    const { state } = databaseFixture();
    state.userIds = [];
    expect(await runBulkSegmentation()).toEqual({
      processed: 0,
      segmented: 0,
      errors: 0,
    });
    expect(state.bookingReads).toEqual([]);
  });
});
