import { strict as assert } from "node:assert";
import mysql from "mysql2/promise";
import { afterAll, beforeAll, beforeEach, describe, it, vi } from "vitest";
import {
  createPaidBookingNativeFixture,
  type PaidBookingNativeFixture,
} from "./helpers/paid-booking-native-fixture";

// Pricing reads a customer's segment profile, and the profile persists the
// customer's segment membership on its own connection. A caller can already
// hold that customer's row lock in its own transaction (a booking
// modification quote does). The profile must not wait on that caller: before
// the fix, every such quote waited out innodb_lock_wait_timeout (50 s).
const suite =
  process.env.AIS_DISPOSABLE_DATABASE === "true" &&
  process.env.NODE_ENV === "test" &&
  process.env.DATABASE_URL
    ? describe
    : describe.skip;

const NATIVE_CASE_TIMEOUT_MS = 60_000;
const USER = 9;
// Well under the 50 s default lock wait timeout, with room for a loaded runner.
const NO_WAIT_BOUND_MS = 10_000;

suite.sequential("customer segment profile under a caller's row lock", () => {
  let fixture: PaidBookingNativeFixture;
  let service: typeof import("../services/pricing/customer-segmentation.service");
  let cache: typeof import("../services/cache.service").cacheService;
  let closePool: () => Promise<void>;
  let holder: mysql.Connection;
  let reader: mysql.Connection;
  const previous = process.env.DATABASE_URL;

  beforeAll(async () => {
    fixture = await createPaidBookingNativeFixture("ais_segment_lock");
    process.env.DATABASE_URL = fixture.databaseUrl;
    ({ closePool } = await import("../db"));
    service = await import("../services/pricing/customer-segmentation.service");
    ({ cacheService: cache } = await import("../services/cache.service"));
    holder = await mysql.createConnection(fixture.databaseUrl);
    reader = await mysql.createConnection(fixture.databaseUrl);
  }, NATIVE_CASE_TIMEOUT_MS);

  afterAll(async () => {
    try {
      await holder?.end();
      await reader?.end();
      await closePool?.();
    } finally {
      process.env.DATABASE_URL = previous;
      await fixture?.close();
    }
  });

  beforeEach(async () => {
    await fixture.reset();
    await fixture.seed();
    await reader.query(
      `INSERT INTO customer_segments
         (name, segmentType, criteria, priceMultiplier, maxDiscount, priorityAccess, isActive)
       VALUES ('Lock test segment', 'frequency', ?, '0.9000', '0.3000', false, true)`,
      [JSON.stringify({ minBookings: 0 })]
    );
  }, NATIVE_CASE_TIMEOUT_MS);

  async function holdCustomerRow() {
    await holder.query("START TRANSACTION");
    await holder.query("SELECT id FROM users WHERE id = ? FOR UPDATE", [USER]);
  }

  async function activeMemberships() {
    const [rows] = await reader.query<mysql.RowDataPacket[]>(
      "SELECT segmentId FROM customer_segment_assignments WHERE userId = ? AND isActive = true",
      [USER]
    );
    return rows.length;
  }

  it(
    "prices without waiting on the caller's lock, then persists membership once the lock is released",
    async () => {
      await holdCustomerRow();
      // Redis can still hold this profile from an earlier run; start cold so
      // the busy path is the one that decides whether to cache.
      const cacheGet = vi.spyOn(cache, "get").mockResolvedValue(null);
      const cacheSet = vi.spyOn(cache, "set");
      try {
        const started = Date.now();
        const profile = await service.getCustomerProfile(USER);
        const elapsed = Date.now() - started;
        assert.ok(
          elapsed < NO_WAIT_BOUND_MS,
          `profile waited ${elapsed} ms on the caller's row lock`
        );
        assert.ok(
          profile.segments.some(s => s.segmentName === "Lock test segment"),
          "the computed segments still price the customer"
        );
        assert.equal(
          await activeMemberships(),
          0,
          "membership is not persisted while the caller holds the lock"
        );
        assert.ok(
          !cacheSet.mock.calls.some(([key]) =>
            String(key).startsWith(`customer_profile:${USER}:`)
          ),
          "an unpersisted profile is not cached, so the next request persists"
        );
      } finally {
        cacheGet.mockRestore();
        cacheSet.mockRestore();
        await holder.query("COMMIT");
      }

      const profile = await service.getCustomerProfile(USER);
      assert.ok(
        profile.segments.some(s => s.segmentName === "Lock test segment")
      );
      assert.equal(
        await activeMemberships(),
        1,
        "the next request persists the membership"
      );
    },
    NATIVE_CASE_TIMEOUT_MS
  );

  it(
    "reports a busy customer as an error in the bulk pass, not as processed",
    async () => {
      const [[{ total }]] = await reader.query<mysql.RowDataPacket[]>(
        "SELECT COUNT(*) AS total FROM users"
      );
      await holdCustomerRow();
      let result: Awaited<ReturnType<typeof service.runBulkSegmentation>>;
      try {
        result = await service.runBulkSegmentation();
      } finally {
        await holder.query("COMMIT");
      }
      assert.equal(
        result.errors,
        1,
        "the busy customer is counted as an error"
      );
      assert.equal(
        result.processed,
        Number(total) - 1,
        "only customers whose membership was written count as processed"
      );
      assert.equal(await activeMemberships(), 0);

      const rerun = await service.runBulkSegmentation();
      assert.equal(rerun.errors, 0);
      assert.equal(await activeMemberships(), 1, "the next bulk pass persists");
    },
    NATIVE_CASE_TIMEOUT_MS
  );
});
