import { strict as assert } from "node:assert";
import { afterAll, beforeAll, beforeEach, describe, it, vi } from "vitest";
import * as schema from "../../drizzle/schema";
import {
  createPaidBookingNativeFixture,
  type PaidBookingNativeFixture,
} from "./helpers/paid-booking-native-fixture";

// The outbox write is the last statement of the delivery transaction. Failing
// it once proves the transaction rolls back the notification and the alert
// stamp together, and that the retry delivers exactly once.
const outboxFailure = vi.hoisted(() => ({ failNext: false }));
vi.mock("../services/outbox.service", async importOriginal => {
  const actual =
    await importOriginal<typeof import("../services/outbox.service")>();
  return {
    ...actual,
    recordEvent: async (...args: Parameters<typeof actual.recordEvent>) => {
      if (outboxFailure.failNext) {
        outboxFailure.failNext = false;
        throw new Error("SYNTHETIC_OUTBOX_FAILURE");
      }
      return actual.recordEvent(...args);
    },
  };
});
vi.mock("../services/email.service", async importOriginal => {
  const actual =
    await importOriginal<typeof import("../services/email.service")>();
  return { ...actual, sendNotificationEmail: async () => undefined };
});

const suite =
  process.env.AIS_DISPOSABLE_DATABASE === "true" &&
  process.env.NODE_ENV === "test" &&
  process.env.DATABASE_URL
    ? describe
    : describe.skip;

// Each case reseeds a native schema (fixture.reset) before it runs, which takes
// several seconds on a loaded CI runner. The repo's 10 s testTimeout left a
// timed-out case still writing while the next one seeded (duplicate key on
// airlines.PRIMARY).
const NATIVE_CASE_TIMEOUT_MS = 60_000;

const neverQuiet = { startHour: 0, endHour: 0, timeZone: "UTC" };
const USER = 9;

suite.sequential("price alert delivery cap on native MySQL", () => {
  let fixture: PaidBookingNativeFixture;
  let service: typeof import("../services/price-alerts.service");
  let notificationService: typeof import("../services/notification.service");
  let outboxService: typeof import("../services/outbox.service");
  let closePool: () => Promise<void>;
  const previous = process.env.DATABASE_URL;

  beforeAll(async () => {
    fixture = await createPaidBookingNativeFixture("ais_price_alerts");
    process.env.DATABASE_URL = fixture.databaseUrl;
    ({ closePool } = await import("../db"));
    service = await import("../services/price-alerts.service");
    notificationService = await import("../services/notification.service");
    outboxService = await import("../services/outbox.service");
  }, 60000);

  afterAll(async () => {
    try {
      await closePool?.();
    } finally {
      process.env.DATABASE_URL = previous;
      await fixture?.close();
    }
  });

  async function seedRoutes(alertCount: number) {
    await fixture.reset();
    await fixture.seed();
    // Four destinations so one user can hold four distinct alerts
    // (one alert per user, route and cabin is enforced by a unique index).
    const extra = [3, 4, 5, 6];
    await fixture.db.insert(schema.airports).values(
      extra.map(id => ({
        id,
        code: `NM${id}`,
        name: `Destination ${id}`,
        city: `City ${id}`,
        country: "SA",
        timezone: "UTC",
      }))
    );
    await fixture.db.insert(schema.flights).values(
      extra.map(id => ({
        id: 40 + id,
        tenantId: 3,
        airlineId: 3,
        flightNumber: `NM${40 + id}`,
        originId: 1,
        destinationId: id,
        departureTime: new Date("2030-07-01T12:00:00Z"),
        arrivalTime: new Date("2030-07-01T14:00:00Z"),
        economySeats: 8,
        economyAvailable: 8,
        economyPrice: 10000,
        businessSeats: 2,
        businessAvailable: 2,
        businessPrice: 20000,
      }))
    );
    await fixture.db.insert(schema.priceAlerts).values(
      extra.slice(0, alertCount).map(id => ({
        id,
        userId: USER,
        originId: 1,
        destinationId: id,
        targetPrice: 20000,
        cabinClass: "economy" as const,
        isActive: true,
      }))
    );
  }

  async function counts() {
    const [[inbox]] = await fixture.pool.query<any[]>(
      "select count(*) as n from notifications where userId = ? and title = ?",
      [USER, "Price alert: target reached"]
    );
    const [[ledger]] = await fixture.pool.query<any[]>(
      "select count(*) as n from outbox where aggregateType = 'user' and aggregateId = ? and eventType = ?",
      [String(USER), service.PRICE_ALERT_DELIVERED_EVENT]
    );
    const [stamped] = await fixture.pool.query<any[]>(
      "select id from price_alerts where userId = ? and notifiedAt is not null order by id",
      [USER]
    );
    return {
      inbox: Number(inbox.n),
      ledger: Number(ledger.n),
      stamped: stamped.map(r => Number(r.id)),
    };
  }

  beforeEach(() => {
    outboxFailure.failNext = false;
  });

  it(
    "(a) keeps the cap after the customer deletes the delivered notifications",
    async () => {
      await seedRoutes(4);
      const first = await service.checkAlerts({ quietHours: neverQuiet });
      assert.equal(first.alertsTriggered, 4);
      assert.equal(first.deferredDailyCap, 1);
      assert.equal(first.deferredQuietHours, 0);
      let c = await counts();
      assert.equal(c.inbox, 3);
      assert.equal(c.ledger, 3);
      assert.equal(c.stamped.length, 3);

      // The inbox is mutable; the ledger is not.
      await notificationService.deleteAllNotifications(USER);
      c = await counts();
      assert.equal(c.inbox, 0);
      assert.equal(c.ledger, 3);

      const second = await service.checkAlerts({ quietHours: neverQuiet });
      // Only the undelivered alert is eligible again; the three stamped ones
      // are inside their cooldown. It stays deferred by the ledger count.
      assert.equal(second.alertsTriggered, 1);
      assert.equal(second.deferredDailyCap, 1);
      c = await counts();
      assert.equal(c.inbox, 0);
      assert.equal(c.ledger, 3);
      assert.equal(c.stamped.length, 3);
    },
    NATIVE_CASE_TIMEOUT_MS
  );

  it(
    "(b) parallel runs with one remaining slot deliver at most one alert",
    async () => {
      await seedRoutes(2);
      // Two deliveries already in the ledger for this user inside the window.
      for (const alertId of [101, 102])
        await outboxService.recordEvent(fixture.db, {
          aggregateType: "user",
          aggregateId: USER,
          eventType: service.PRICE_ALERT_DELIVERED_EVENT,
          tenantId: null,
          payload: {
            userId: USER,
            alertId,
            notificationId: alertId,
            observedPrice: 9000,
            observedAt: new Date().toISOString(),
          },
        });
      const [r1, r2] = await Promise.all([
        service.checkAlerts({ quietHours: neverQuiet }),
        service.checkAlerts({ quietHours: neverQuiet }),
      ]);
      const c = await counts();
      assert.equal(c.inbox, 1);
      assert.equal(c.ledger, 3);
      assert.equal(c.stamped.length, 1);
      // Every triggered alert across both runs was either sent once, deferred
      // by the cap, or found already delivered by the other run.
      const triggered = r1.alertsTriggered + r2.alertsTriggered;
      const accounted =
        1 +
        r1.deferredDailyCap +
        r2.deferredDailyCap +
        r1.alreadyDelivered +
        r2.alreadyDelivered;
      assert.equal(accounted, triggered);
    },
    NATIVE_CASE_TIMEOUT_MS
  );

  it(
    "(c) a failure after the notification insert rolls everything back and the retry delivers once",
    async () => {
      await seedRoutes(1);
      outboxFailure.failNext = true;
      const failed = await service.checkAlerts({ quietHours: neverQuiet });
      assert.equal(failed.alertsTriggered, 1);
      let c = await counts();
      assert.deepEqual(c, { inbox: 0, ledger: 0, stamped: [] });

      const retried = await service.checkAlerts({ quietHours: neverQuiet });
      assert.equal(retried.alertsTriggered, 1);
      assert.equal(retried.alreadyDelivered, 0);
      c = await counts();
      assert.deepEqual(c, { inbox: 1, ledger: 1, stamped: [3] });

      // A third run inside the cooldown neither duplicates nor re-stamps.
      const third = await service.checkAlerts({ quietHours: neverQuiet });
      assert.equal(third.alertsTriggered, 0);
      c = await counts();
      assert.deepEqual(c, { inbox: 1, ledger: 1, stamped: [3] });
    },
    NATIVE_CASE_TIMEOUT_MS
  );

  it(
    "defers inside quiet hours without stamping the alert",
    async () => {
      await seedRoutes(1);
      const result = await service.checkAlerts({
        quietHours: { startHour: 0, endHour: 24, timeZone: "UTC" },
      });
      assert.equal(result.alertsTriggered, 1);
      assert.equal(result.deferredQuietHours, 1);
      assert.deepEqual(await counts(), { inbox: 0, ledger: 0, stamped: [] });
    },
    NATIVE_CASE_TIMEOUT_MS
  );
});
