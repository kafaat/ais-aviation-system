import { eq, sql } from "drizzle-orm";
import { responseContracts } from "../contracts/refunds";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import * as schema from "../../drizzle/schema";
import {
  createPaidBookingNativeFixture,
  type PaidBookingNativeFixture,
} from "./helpers/paid-booking-native-fixture";

/**
 * S-08, owner decision 6 (issue #327): settling held refunds by the chargeback
 * after a lost dispute. The bank has already returned a lost dispute's amount
 * L, taken from its funds_withdrawn adjustment. Saved refunds of the lost
 * collection that never reached the provider share L in creation order: a
 * fully covered refund closes with no provider call; an ordinary command sends
 * only the uncovered remainder under its own key; a split payer share or order
 * refund only partly covered goes to review; a refund already sent is never
 * sent again; a provider refund found for a share after its payer's lost
 * dispute goes to finance review instead of being settled (owner decision,
 * "surface it to finance"). These cases drive the verified Stripe event path
 * and the refund workers on migrated native MySQL tables; provider responses
 * are synthetic.
 * Coupon cases pin the suspension rules the refund paths depend on.
 */
const provider = vi.hoisted(() => ({
  db: null as any,
  refund: null as any,
  create: null as any,
  byId: {} as Record<string, any>,
  // The whole refund list, in order, when it is more than the last refund.
  history: null as any[] | null,
  // Runs as a provider refund list is read.
  beforeList: (async () => undefined) as () => Promise<unknown>,
  beforeRetrieve: (async (_id: string) => undefined) as (
    id: string
  ) => Promise<unknown>,
}));
vi.mock("../db", () => ({ getDb: () => provider.db }));
vi.mock("../stripe", () => ({
  stripe: {
    refunds: {
      create: (...args: unknown[]) => provider.create(...args),
      retrieve: async (id: string) => {
        await provider.beforeRetrieve(id);
        return provider.byId[id] ?? provider.refund;
      },
      list: (params: { payment_intent?: string }) => ({
        async *[Symbol.asyncIterator]() {
          await provider.beforeList();
          for (const refund of provider.history ?? [provider.refund])
            if (refund?.payment_intent === params.payment_intent) yield refund;
        },
      }),
    },
  },
}));
vi.mock("../_core/middleware/procedure-rate-limit", () => ({
  enforceProcedureRateLimit: vi.fn(),
}));
import { processStripeEvent } from "../webhooks/stripe";
import { recordEvent } from "../services/outbox.service";
import { recordReviewConflict } from "../services/split-refund-review.service";
import { createRefund } from "../services/refunds.service";
import {
  getSplitRefundCancellation,
  processPendingSplitRefunds,
  reserveSplitRefundCancellation,
  resumeSplitRefundCancellation,
} from "../services/split-refund.service";
import { quotePaidOrderService } from "../services/order-servicing.service";
import { checkInPassengers } from "../services/departure-control.service";
import { readTicketDocument } from "../services/ticket-documents.service";
import {
  processOrdinaryRefundCancellation,
  processPendingOrdinaryRefunds,
  reserveOrdinaryRefundCancellation,
} from "../services/ordinary-refund.service";
import { processPendingOrderRefunds } from "../services/order-refunds.service";
import { getRefundStats } from "../services/refunds-stats.service";
import {
  getFlightCancellationStatus,
  processFlightCancellations,
  requestFlightCancellation,
} from "../services/flight-cancellation.service";

const nativeDescribe =
  process.env.AIS_DISPOSABLE_DATABASE === "true" &&
  process.env.NODE_ENV === "test" &&
  process.env.DATABASE_URL
    ? describe
    : describe.skip;

// Six hours before flight 41: check-in is open.
const now = new Date("2030-06-10T06:00:00Z");
const intent = "pi_native_s08";
const owner = { userId: 9, tenantId: 3, role: "user" };
const customer = { id: 9, role: "user", tenantId: 3 };
const admin = { id: 20, role: "admin" };
const ticket = (passengerId: number) => `06500000000${passengerId}`;
const later = (minutes: number) =>
  vi.setSystemTime(new Date(now.getTime() + minutes * 60_000));
const payerA = {
  id: "dp_native_s08_a",
  payment_intent: `${intent}_a`,
  amount: 10000,
};
const payerB = {
  id: "dp_native_s08_b",
  payment_intent: `${intent}_b`,
  amount: 10000,
};
const outage = () => new Error("Synthetic provider outage");
const flightCancellation = {
  flightId: 41,
  reason: "Native S-08 flight cancellation",
  actorId: 20,
  tenantId: 3,
};
// Order refund ids. Where two refunds are due together, the later-created one
// has the smaller id, so the worker may meet it first; allocation still
// follows creation order.
const largeId = "ffffffff-0000-4000-8000-000000000001";
const smallId = "00000000-0000-4000-8000-000000000002";

nativeDescribe.sequential(
  "S-08 chargeback settlement of held refunds on native MySQL",
  () => {
    let fixture: PaidBookingNativeFixture;
    let sequence = 0;

    async function deliver(
      type: string,
      overrides: Record<string, unknown> = {},
      id = `evt_native_s08_${++sequence}`
    ) {
      const object = {
        id: "dp_native_s08",
        object: "dispute",
        charge: "ch_native_s08",
        payment_intent: intent,
        amount: 20000,
        currency: "sar",
        status: "needs_response",
        reason: "fraudulent",
        ...overrides,
      };
      await fixture.db.transaction(tx =>
        processStripeEvent(
          tx as never,
          {
            id,
            type,
            data: { object },
          } as never
        )
      );
      return id;
    }
    const withdraw = (overrides: Record<string, unknown> = {}, id?: string) =>
      deliver(
        "charge.dispute.funds_withdrawn",
        { status: "under_review", ...overrides },
        id
      );
    const close = (
      status: "lost" | "won",
      overrides: Record<string, unknown> = {},
      id?: string
    ) => deliver("charge.dispute.closed", { ...overrides, status }, id);

    async function coupons() {
      return fixture.db
        .select({
          passengerId: schema.ticketCoupons.passengerId,
          status: schema.ticketCoupons.status,
          suspendedFromStatus: schema.ticketCoupons.suspendedFromStatus,
        })
        .from(schema.ticketCoupons)
        .where(eq(schema.ticketCoupons.bookingId, 71))
        .orderBy(schema.ticketCoupons.passengerId);
    }
    async function bookingStatus() {
      const [booking] = await fixture.db
        .select({ status: schema.bookings.status })
        .from(schema.bookings)
        .where(eq(schema.bookings.id, 71));
      return booking.status;
    }
    async function ordinaryCommand() {
      const [saved] = await fixture.db
        .select()
        .from(schema.ordinaryBookingRefunds);
      return saved;
    }
    // Posted refund deltas; a refund settled by the chargeback posts none.
    async function refundLedger() {
      return (
        await fixture.db
          .select({
            type: schema.financialLedger.type,
            amount: schema.financialLedger.amount,
            paymentIntentId: schema.financialLedger.stripePaymentIntentId,
          })
          .from(schema.financialLedger)
          .orderBy(schema.financialLedger.id)
      ).filter(row => ["refund", "partial_refund"].includes(row.type));
    }
    // A cancellation refund saved, queued, before any dispute.
    async function reserveQueued(amount: number) {
      return reserveOrdinaryRefundCancellation(fixture.db as never, {
        bookingId: 71,
        actor: admin,
        userId: 9,
        tenantId: 3,
        request: {
          payment_intent: intent,
          amount,
          reason: "requested_by_customer" as const,
          metadata: {
            bookingId: "71",
            refundOperationId: `booking-71-refund-${amount}`,
          },
        },
        baseRefundedAmount: 0,
      });
    }
    // Provider refunds with their own ids, retrievable by id. A request on
    // the failing collection meets a transport error instead.
    function distinctRefunds(status = "pending", failing?: string) {
      provider.create = vi.fn(async (request: any) => {
        if (request.payment_intent === failing) throw outage();
        provider.refund = {
          id: `re_${request.payment_intent}`,
          object: "refund",
          status,
          amount: request.amount,
          currency: "sar",
          payment_intent: request.payment_intent,
          charge: `ch_${request.payment_intent}`,
          metadata: request.metadata,
        };
        provider.byId[provider.refund.id] = provider.refund;
        return provider.refund;
      });
    }
    const sentTo = (paymentIntentId: string) =>
      provider.create.mock.calls.filter(
        ([request]: [{ payment_intent: string }]) =>
          request.payment_intent === paymentIntentId
      ).length;

    // Two payers, each with an applied receipt of 10000.
    async function splitFunding() {
      await fixture.db
        .update(schema.bookings)
        .set({ stripePaymentIntentId: null })
        .where(eq(schema.bookings.id, 71));
      await fixture.db
        .delete(schema.paymentReceipts)
        .where(eq(schema.paymentReceipts.paymentIntentId, intent));
      for (const [index, payer] of ["a", "b"].entries()) {
        await fixture.db.insert(schema.paymentSplits).values({
          id: 501 + index,
          bookingId: 71,
          payerEmail: `payer-${payer}@example.test`,
          payerName: `Payer ${payer}`,
          amount: 10000,
          percentage: "50.00",
          status: "paid",
          stripePaymentIntentId: `${intent}_${payer}`,
          paymentToken: `native-s08-share-${payer}`,
          expiresAt: new Date("2030-06-09T00:00:00Z"),
        });
        await fixture.db.insert(schema.paymentReceipts).values({
          paymentIntentId: `${intent}_${payer}`,
          bookingId: 71,
          targetId: 501 + index,
          userId: 9,
          kind: "split_payment",
          amount: 10000,
          refundedAmount: 0,
          currency: "SAR",
          settlementStatus: "applied",
        });
      }
    }
    // A split cancellation reserved before any dispute: one share per payer.
    async function reserveSplitCancellation() {
      const available = await getSplitRefundCancellation(71, customer);
      await reserveSplitRefundCancellation(
        {
          bookingId: 71,
          quoteHash: available.quote!.quoteHash,
          reason: "requested_by_customer",
        },
        customer
      );
      return available;
    }
    const splitItems = () =>
      fixture.db
        .select({
          paymentIntentId: schema.bookingRefundItems.paymentIntentId,
          status: schema.bookingRefundItems.status,
          errorCode: schema.bookingRefundItems.errorCode,
          refundId: schema.bookingRefundItems.refundId,
          providerStatus: schema.bookingRefundItems.providerStatus,
          refundAmount: schema.bookingRefundItems.refundAmount,
          createdAt: schema.bookingRefundItems.createdAt,
        })
        .from(schema.bookingRefundItems)
        .orderBy(schema.bookingRefundItems.splitId);
    async function planStatus() {
      const [plan] = await fixture.db.select().from(schema.bookingRefundPlans);
      return plan.status;
    }
    async function queueOrderRefund(row: {
      id: string;
      modificationId: number;
      amount: number;
      createdAt: Date;
      paymentIntentId?: string;
    }) {
      await fixture.db.insert(schema.orderServiceRefunds).values({
        bookingId: 71,
        paymentIntentId: intent,
        baseRefundedAmount: 0,
        status: "queued",
        nextAttemptAt: now,
        ...row,
      });
    }
    // Two saved order refunds on the funding collection, 5000 then 10000,
    // both due.
    async function twoOrderRefunds() {
      await queueOrderRefund({
        id: largeId,
        modificationId: 9001,
        amount: 5000,
        createdAt: new Date(now.getTime() - 120_000),
      });
      await queueOrderRefund({
        id: smallId,
        modificationId: 9002,
        amount: 10000,
        createdAt: new Date(now.getTime() - 60_000),
      });
    }
    const orderRows = () =>
      fixture.db
        .select({
          id: schema.orderServiceRefunds.id,
          amount: schema.orderServiceRefunds.amount,
          status: schema.orderServiceRefunds.status,
          errorCode: schema.orderServiceRefunds.errorCode,
          refundId: schema.orderServiceRefunds.refundId,
        })
        .from(schema.orderServiceRefunds)
        .orderBy(schema.orderServiceRefunds.createdAt);
    const orderStates = async () =>
      (await orderRows()).map(row => [row.status, row.errorCode]);
    const jobs = () =>
      fixture.db
        .select({ status: schema.flightCancellationJobs.status })
        .from(schema.flightCancellationJobs);

    beforeAll(async () => {
      fixture = await createPaidBookingNativeFixture("ais_dispute_coupons");
    }, 60000);
    beforeEach(async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(now);
      await fixture.reset();
      await fixture.seed();
      sequence = 0;
      provider.db = fixture.db;
      provider.refund = null;
      provider.byId = {};
      provider.history = null;
      provider.beforeList = async () => undefined;
      provider.beforeRetrieve = async () => undefined;
      provider.create = vi.fn(async (request: any) => {
        provider.refund = {
          id: "re_native_s08",
          object: "refund",
          status: "pending",
          amount: request.amount,
          currency: "sar",
          payment_intent: request.payment_intent,
          charge: "ch_native_s08",
          metadata: request.metadata,
        };
        return provider.refund;
      });
      await fixture.db.insert(schema.users).values({
        id: 20,
        openId: "native-s08-operator",
        tenantId: 3,
        role: "ops",
      });
      await fixture.db
        .update(schema.bookings)
        .set({
          status: "confirmed",
          paymentStatus: "paid",
          seatsReserved: true,
          stripePaymentIntentId: intent,
          createdAt: new Date("2030-05-01T00:00:00Z"),
        })
        .where(eq(schema.bookings.id, 71));
      await fixture.db
        .update(schema.flights)
        .set({ economyAvailable: 6 })
        .where(eq(schema.flights.id, 41));
      await fixture.db.insert(schema.paymentReceipts).values({
        paymentIntentId: intent,
        bookingId: 71,
        targetId: 71,
        userId: 9,
        kind: "booking",
        amount: 20000,
        refundedAmount: 0,
        currency: "SAR",
        settlementStatus: "applied",
      });
      await fixture.db.insert(schema.payments).values({
        tenantId: 3,
        bookingId: 71,
        amount: 20000,
        currency: "SAR",
        method: "card",
        provider: "stripe",
        status: "completed",
        stripePaymentIntentId: intent,
      });
      for (const [i, passengerId] of [81, 82].entries()) {
        await fixture.db
          .update(schema.passengers)
          .set({ ticketNumber: ticket(passengerId) })
          .where(eq(schema.passengers.id, passengerId));
        await fixture.db.insert(schema.ticketCoupons).values({
          bookingId: 71,
          passengerId,
          flightId: 41,
          ticketNumber: ticket(passengerId),
          couponNumber: 1,
          status: "O",
        });
        await fixture.db.insert(schema.seatInventory).values({
          flightId: 41,
          seatMapId: 1,
          seatNumber: `12${i ? "B" : "A"}`,
          row: 12,
          column: i ? "B" : "A",
          cabinClass: "economy",
          seatType: "window",
          status: "available",
        });
      }
    }, 40000);
    afterEach(() => vi.useRealTimers());
    afterAll(async () => {
      await fixture?.close();
    });

    describe("ordinary cancellation refund", () => {
      it("a lost amount equal to the refund settles it with no provider call", async () => {
        await reserveQueued(5000);
        await withdraw({ amount: 5000 });
        await close("lost", { amount: 5000 });
        later(61);
        await expect(processPendingOrdinaryRefunds()).resolves.toEqual({
          scanned: 1,
          failed: 0,
        });
        expect(await ordinaryCommand()).toMatchObject({
          status: "succeeded",
          errorCode: "settled_by_chargeback",
          amount: 0,
        });
        expect(provider.create).not.toHaveBeenCalled();
      });

      it("a contradictory won close after the settlement reaches no provider and reopens no coupon of the cancelled booking", async () => {
        await reserveQueued(5000);
        await withdraw();
        await close("lost");
        later(61);
        await processPendingOrdinaryRefunds();
        expect(await ordinaryCommand()).toMatchObject({
          status: "succeeded",
          errorCode: "settled_by_chargeback",
        });
        await close("won");
        later(200);
        await expect(processPendingOrdinaryRefunds()).resolves.toEqual({
          scanned: 0,
          failed: 0,
        });
        expect(await bookingStatus()).toBe("cancelled");
        expect(
          (await coupons()).some(c => c.status === "O" || c.status === "C")
        ).toBe(false);
        expect(provider.create).not.toHaveBeenCalled();
        expect(await refundLedger()).toEqual([]);
        expect(await getRefundStats()).toMatchObject({
          totalRefunds: 0,
          pendingRefunds: 0,
          reviewRequiredRefunds: 0,
        });
      });

      it("a lost close then a won close before the worker runs sends the full refund once under its own key", async () => {
        await reserveQueued(5000);
        await withdraw();
        await close("lost");
        await close("won");
        later(61);
        await processPendingOrdinaryRefunds();
        later(200);
        await processPendingOrdinaryRefunds();
        expect(provider.create).toHaveBeenCalledTimes(1);
        expect(provider.create).toHaveBeenCalledWith(
          expect.objectContaining({ payment_intent: intent, amount: 5000 }),
          { idempotencyKey: "booking-71-refund-5000" }
        );
      });

      it("new refunds of the lost collection are refused after the lost close", async () => {
        await withdraw();
        await close("lost");
        await expect(
          createRefund({ bookingId: 71, userId: 9, amount: 5000 }, admin)
        ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
        await expect(
          createRefund({ bookingId: 71, userId: 9 }, admin)
        ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
        expect(provider.create).not.toHaveBeenCalled();
        expect(await ordinaryCommand()).toBeUndefined();
      });

      it("a remainder whose send failed is retried under the same remainder key and is never covered again", async () => {
        await reserveQueued(15000);
        await withdraw({ amount: 5000 });
        await close("lost", { amount: 5000 });
        const ok = provider.create;
        provider.create = vi.fn(async () => {
          throw outage();
        });
        later(61);
        await processPendingOrdinaryRefunds();
        expect(provider.create).toHaveBeenCalledTimes(1);
        expect(await ordinaryCommand()).toMatchObject({
          amount: 10000,
          operationId: "booking-71-refund-15000:chargeback-remainder",
        });
        provider.create = ok;
        later(200);
        await processPendingOrdinaryRefunds();
        later(400);
        await processPendingOrdinaryRefunds();
        expect(ok).toHaveBeenCalledTimes(1);
        expect(ok).toHaveBeenCalledWith(
          expect.objectContaining({ amount: 10000 }),
          { idempotencyKey: "booking-71-refund-15000:chargeback-remainder" }
        );
        expect(await ordinaryCommand()).toMatchObject({
          amount: 10000,
          status: "pending",
        });
      });

      it("a command already sent with an unknown outcome goes to review after the lost close and is never sent again", async () => {
        const sent = provider.create;
        provider.create = vi.fn(async () => {
          throw outage();
        });
        await expect(
          createRefund({ bookingId: 71, userId: 9, amount: 5000 }, admin)
        ).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
        provider.create = sent;
        await withdraw();
        await close("lost");
        later(61);
        await processPendingOrdinaryRefunds();
        expect(await ordinaryCommand()).toMatchObject({
          status: "review_required",
          errorCode: "unknown_provider_outcome",
          refundId: null,
        });
        expect(sent).not.toHaveBeenCalled();
      });
    });

    describe("allocation of the lost amount", () => {
      it.each([
        {
          L: 3000,
          first: ["review_required", "chargeback_partial_cover"],
          second: ["succeeded", null],
          calls: 1,
        },
        {
          L: 4999,
          first: ["review_required", "chargeback_partial_cover"],
          second: ["succeeded", null],
          calls: 1,
        },
        {
          L: 5000,
          first: ["succeeded", "settled_by_chargeback"],
          second: ["succeeded", null],
          calls: 1,
        },
        {
          L: 8000,
          first: ["succeeded", "settled_by_chargeback"],
          second: ["review_required", "chargeback_partial_cover"],
          calls: 0,
        },
        {
          L: 15000,
          first: ["succeeded", "settled_by_chargeback"],
          second: ["succeeded", "settled_by_chargeback"],
          calls: 0,
        },
      ])(
        "two held order refunds share L=$L in creation order; replays and later runs change nothing",
        async ({ L, first, second, calls }) => {
          await twoOrderRefunds();
          await withdraw({ amount: L });
          await processPendingOrderRefunds();
          expect(await orderStates()).toEqual([
            ["queued", "dispute_funds_withdrawn"],
            ["queued", "dispute_funds_withdrawn"],
          ]);
          const lost = await close("lost", { amount: L });
          distinctRefunds("succeeded");
          later(61);
          await processPendingOrderRefunds();
          const rows = await orderRows();
          expect(rows.map(r => [r.status, r.errorCode])).toEqual([
            first,
            second,
          ]);
          expect(provider.create).toHaveBeenCalledTimes(calls);
          if (calls)
            expect(provider.create).toHaveBeenCalledWith(
              expect.objectContaining({
                payment_intent: intent,
                amount: 10000,
              }),
              { idempotencyKey: `order-refund:${smallId}` }
            );
          const ledger = await refundLedger();
          expect(ledger.length).toBe(calls);
          await close("lost", { amount: L }, lost);
          later(300);
          await processPendingOrderRefunds();
          expect(await orderRows()).toEqual(rows);
          expect(provider.create).toHaveBeenCalledTimes(calls);
          expect(await refundLedger()).toEqual(ledger);
          expect(await getRefundStats()).toMatchObject({
            totalRefunds: calls,
            totalRefundedAmount: calls * 10000,
          });
        }
      );

      it.each([
        { L: 5000, second: ["succeeded", null], calls: 1 },
        {
          L: 12000,
          second: ["review_required", "chargeback_partial_cover"],
          calls: 0,
        },
        { L: 20000, second: ["succeeded", "settled_by_chargeback"], calls: 0 },
      ])(
        "an order refund saved after an earlier one was settled gets only what the settled refund left of L=$L",
        async ({ L, second, calls }) => {
          await queueOrderRefund({
            id: smallId,
            modificationId: 9001,
            amount: 5000,
            createdAt: new Date(now.getTime() - 120_000),
          });
          await withdraw({ amount: L });
          await close("lost", { amount: L });
          distinctRefunds("succeeded");
          later(1);
          await processPendingOrderRefunds();
          expect(await orderStates()).toEqual([
            ["succeeded", "settled_by_chargeback"],
          ]);
          await queueOrderRefund({
            id: largeId,
            modificationId: 9002,
            amount: 10000,
            createdAt: new Date(now.getTime() - 60_000),
          });
          later(5);
          await processPendingOrderRefunds();
          expect(await orderStates()).toEqual([
            ["succeeded", "settled_by_chargeback"],
            second,
          ]);
          expect(provider.create).toHaveBeenCalledTimes(calls);
          if (calls)
            expect(provider.create).toHaveBeenCalledWith(
              expect.objectContaining({ amount: 10000 }),
              { idempotencyKey: `order-refund:${largeId}` }
            );
        }
      );

      it("a partly covered order refund in review keeps its share of L, so a later refund is sent in full", async () => {
        await queueOrderRefund({
          id: smallId,
          modificationId: 9001,
          amount: 5000,
          createdAt: new Date(now.getTime() - 120_000),
        });
        await withdraw({ amount: 3000 });
        await close("lost", { amount: 3000 });
        distinctRefunds("succeeded");
        later(1);
        await processPendingOrderRefunds();
        expect(await orderStates()).toEqual([
          ["review_required", "chargeback_partial_cover"],
        ]);
        await queueOrderRefund({
          id: largeId,
          modificationId: 9002,
          amount: 10000,
          createdAt: new Date(now.getTime() - 60_000),
        });
        later(5);
        await processPendingOrderRefunds();
        expect(await orderStates()).toEqual([
          ["review_required", "chargeback_partial_cover"],
          ["succeeded", null],
        ]);
        expect(provider.create).toHaveBeenCalledTimes(1);
        expect(provider.create).toHaveBeenCalledWith(
          expect.objectContaining({ amount: 10000 }),
          { idempotencyKey: `order-refund:${largeId}` }
        );
      });

      it("an order refund already sent takes no share of L and is never sent again, while a later unsent refund is settled", async () => {
        await queueOrderRefund({
          id: largeId,
          modificationId: 9001,
          amount: 5000,
          createdAt: new Date(now.getTime() - 120_000),
        });
        provider.create = vi.fn(async () => {
          throw outage();
        });
        await processPendingOrderRefunds();
        expect(provider.create).toHaveBeenCalledTimes(1);
        // The send failed in transport: requested, retried a minute later.
        expect(await orderStates()).toEqual([
          ["requesting", "transport_or_reconciliation_error"],
        ]);
        await queueOrderRefund({
          id: smallId,
          modificationId: 9002,
          amount: 5000,
          createdAt: new Date(now.getTime() - 60_000),
        });
        await withdraw({ amount: 5000 });
        await close("lost", { amount: 5000 });
        distinctRefunds("succeeded");
        // Only the unsent refund is due: it is covered in full by L.
        later(0.5);
        await processPendingOrderRefunds();
        expect(await orderStates()).toEqual([
          ["requesting", "transport_or_reconciliation_error"],
          ["succeeded", "settled_by_chargeback"],
        ]);
        // The sent refund is reconciled from provider history, not re-sent.
        later(2);
        await processPendingOrderRefunds();
        expect(await orderRows()).toMatchObject([
          {
            id: largeId,
            status: "review_required",
            errorCode: "unknown_provider_outcome",
            refundId: null,
          },
          { id: smallId, status: "succeeded" },
        ]);
        expect(provider.create).not.toHaveBeenCalled();
        expect(await refundLedger()).toEqual([]);
      });

      it("L is the sum of every lost dispute on the collection, and a lost dispute later won returns nothing", async () => {
        await reserveQueued(9000);
        await withdraw({ amount: 3000 });
        await close("lost", { amount: 3000 });
        const second = { id: "dp_native_s08_2", charge: "ch_native_s08_2" };
        await withdraw({ ...second, amount: 4000 });
        await close("lost", { ...second, amount: 4000 });
        const won = { id: "dp_native_s08_3", charge: "ch_native_s08_3" };
        await withdraw({ ...won, amount: 5000 });
        await close("won", { ...won, amount: 5000 });
        await close("lost", { ...won, amount: 5000 });
        later(61);
        await expect(processPendingOrdinaryRefunds()).resolves.toEqual({
          scanned: 1,
          failed: 0,
        });
        const key = "booking-71-refund-9000:chargeback-remainder";
        expect(provider.create).toHaveBeenCalledTimes(1);
        expect(provider.create).toHaveBeenCalledWith(
          expect.objectContaining({
            payment_intent: intent,
            amount: 2000,
            metadata: expect.objectContaining({
              refundOperationId: key,
              chargebackSettledAmount: "7000",
            }),
          }),
          { idempotencyKey: key }
        );
        expect(await ordinaryCommand()).toMatchObject({
          amount: 2000,
          operationId: key,
          status: "pending",
        });
      });
    });

    describe("split payer shares", () => {
      it("a payer's lost dispute smaller than its share sends that share to review, and the other payer is refunded", async () => {
        await splitFunding();
        await reserveSplitCancellation();
        await withdraw({ ...payerA, amount: 1000 });
        await processPendingSplitRefunds();
        const lost = await close("lost", { ...payerA, amount: 1000 });
        distinctRefunds("succeeded");
        later(61);
        await processPendingSplitRefunds();
        const [a, b] = await splitItems();
        expect(a).toMatchObject({
          status: "review_required",
          errorCode: "chargeback_partial_cover",
          refundId: null,
        });
        expect(b).toMatchObject({
          status: "succeeded",
          refundId: `re_${intent}_b`,
        });
        expect(provider.create).toHaveBeenCalledTimes(1);
        await close("lost", { ...payerA, amount: 1000 }, lost);
        later(300);
        await processPendingSplitRefunds();
        expect(provider.create).toHaveBeenCalledTimes(1);
        expect(await refundLedger()).toEqual([
          expect.objectContaining({ paymentIntentId: `${intent}_b` }),
        ]);
      });

      it("a lost close before its withdrawal holds the payer's share while the other payer is refunded, then settles it", async () => {
        await splitFunding();
        await reserveSplitCancellation();
        await close("lost", payerA);
        distinctRefunds("succeeded");
        later(61);
        await processPendingSplitRefunds();
        let [a, b] = await splitItems();
        expect(a).toMatchObject({
          status: "queued",
          errorCode: "dispute_funds_withdrawn",
          refundId: null,
        });
        expect(b).toMatchObject({ status: "succeeded" });
        expect(provider.create).toHaveBeenCalledTimes(1);
        await withdraw(payerA);
        later(200);
        await processPendingSplitRefunds();
        [a, b] = await splitItems();
        expect(a).toMatchObject({
          status: "succeeded",
          errorCode: "settled_by_chargeback",
          refundId: null,
        });
        expect(provider.create).toHaveBeenCalledTimes(1);
        expect(await planStatus()).toBe("completed");
      });

      it("a payer's lost dispute settles nothing while another payer's dispute still has funds withdrawn", async () => {
        await splitFunding();
        await reserveSplitCancellation();
        await withdraw(payerA);
        await close("lost", payerA);
        await withdraw(payerB);
        distinctRefunds("succeeded");
        later(61);
        await processPendingSplitRefunds();
        expect(
          (await splitItems()).map(item => [item.status, item.errorCode])
        ).toEqual([
          ["queued", "dispute_funds_withdrawn"],
          ["queued", "dispute_funds_withdrawn"],
        ]);
        expect(provider.create).not.toHaveBeenCalled();
        await close("won", payerB);
        later(200);
        await processPendingSplitRefunds();
        const [a, b] = await splitItems();
        expect(a).toMatchObject({
          status: "succeeded",
          errorCode: "settled_by_chargeback",
          refundId: null,
        });
        expect(b).toMatchObject({
          status: "succeeded",
          refundId: `re_${intent}_b`,
        });
        expect(provider.create).toHaveBeenCalledTimes(1);
        expect(await planStatus()).toBe("completed");
      });

      it("a share already sent with an unknown outcome goes to review after the payer's lost close and is never sent again", async () => {
        await splitFunding();
        await reserveSplitCancellation();
        distinctRefunds("succeeded", payerA.payment_intent);
        await processPendingSplitRefunds();
        expect(sentTo(payerA.payment_intent)).toBe(1);
        expect(sentTo(payerB.payment_intent)).toBe(1);
        expect((await splitItems())[0]).toMatchObject({
          status: "requesting",
          errorCode: "provider_unavailable",
          refundId: null,
        });
        await withdraw(payerA);
        await close("lost", payerA);
        later(61);
        await processPendingSplitRefunds();
        const [a, b] = await splitItems();
        expect(a).toMatchObject({
          status: "review_required",
          errorCode: "unknown_provider_outcome",
          refundId: null,
        });
        expect(b).toMatchObject({
          status: "succeeded",
          refundId: `re_${intent}_b`,
        });
        later(200);
        await processPendingSplitRefunds();
        expect(sentTo(payerA.payment_intent)).toBe(1);
        expect(provider.create).toHaveBeenCalledTimes(2);
      });

      it("a settled share keeps its part of L, so a later order refund on that payer's collection is only partly covered", async () => {
        await splitFunding();
        await reserveSplitCancellation();
        await withdraw({ ...payerA, amount: 6000 });
        await close("lost", { ...payerA, amount: 6000 });
        distinctRefunds("succeeded");
        later(61);
        await processPendingSplitRefunds();
        const [a] = await splitItems();
        expect(a).toMatchObject({
          status: "succeeded",
          errorCode: "settled_by_chargeback",
          refundAmount: 2500,
        });
        expect(provider.create).toHaveBeenCalledTimes(1);
        // 6000 - 2500 leaves 3500 for a 5000 refund saved later.
        await queueOrderRefund({
          id: largeId,
          modificationId: 9001,
          amount: 5000,
          paymentIntentId: payerA.payment_intent,
          createdAt: new Date(a.createdAt.getTime() + 60_000),
        });
        later(62);
        await processPendingOrderRefunds();
        expect(await orderStates()).toEqual([
          ["review_required", "chargeback_partial_cover"],
        ]);
        expect(provider.create).toHaveBeenCalledTimes(1);
      });

      // Owner decision on N3 ("surface it to finance"). The provider accepts
      // payer A's refund, but the response is lost; its history shows it.
      function lostResponse() {
        provider.create = vi.fn(async (request: any) => {
          provider.refund = {
            id: `re_${request.payment_intent}`,
            object: "refund",
            status: "succeeded",
            amount: request.amount,
            currency: "sar",
            payment_intent: request.payment_intent,
            charge: `ch_${request.payment_intent}`,
            metadata: request.metadata,
          };
          provider.byId[provider.refund.id] = provider.refund;
          throw outage();
        });
      }
      const resumeA = (actor: { id: number; role: string }) =>
        resumeSplitRefundCancellation({ bookingId: 71, splitId: 501 }, actor);
      async function receiptA() {
        const [receipt] = await fixture.db
          .select()
          .from(schema.paymentReceipts)
          .where(
            eq(schema.paymentReceipts.paymentIntentId, payerA.payment_intent)
          );
        return receipt.refundedAmount;
      }
      async function reviewEvents() {
        return (
          await fixture.db
            .select({ payload: schema.outbox.payload })
            .from(schema.outbox)
            .where(
              eq(schema.outbox.eventType, "booking.split_refund_item_review")
            )
            .orderBy(schema.outbox.id)
        ).map(row => row.payload as { splitId: number; code: string });
      }
      // A verified provider event for a refund, payer A's by default.
      const refundEvent = (
        type: string,
        id: string,
        refund = provider.byId[`re_${payerA.payment_intent}`]
      ) =>
        fixture.db.transaction(tx =>
          processStripeEvent(
            tx as never,
            { id, type, data: { object: refund } } as never
          )
        );
      // Payer A's share after finance review was required: its refund is
      // kept, its receipt and the ledger are untouched, and later resumes,
      // worker runs and a provider event leave it there. Payer B's share is
      // not part of this review and may proceed meanwhile.
      async function expectFinanceReview(providerStatus = "succeeded") {
        const [a, b] = await splitItems();
        expect(a).toMatchObject({
          status: "review_required",
          errorCode: "refund_after_lost_dispute",
          refundId: `re_${payerA.payment_intent}`,
          providerStatus,
        });
        expect(b).toMatchObject({ status: "queued", refundId: null });
        expect(await planStatus()).toBe("review_required");
        expect(await receiptA()).toBe(0);
        expect(await refundLedger()).toEqual([]);
        expect(await reviewEvents()).toEqual([
          expect.objectContaining({
            splitId: 501,
            code: "refund_after_lost_dispute",
          }),
        ]);
        const sentToA = sentTo(payerA.payment_intent);
        await resumeA(admin);
        later(200);
        await processPendingSplitRefunds();
        await refundEvent("refund.updated", "evt_native_s08_refund_a");
        expect((await splitItems())[0]).toEqual(a);
        expect(sentTo(payerA.payment_intent)).toBe(sentToA);
        expect(await receiptA()).toBe(0);
        expect(await reviewEvents()).toHaveLength(1);
      }

      it.each([
        { case: "after its payer's lost close", dispute: true },
        { case: "with no dispute (control)", dispute: false },
      ])(
        "N3: the admin's resume finds the refund of a share sent before, $case",
        async ({ dispute }) => {
          await splitFunding();
          await reserveSplitCancellation();
          lostResponse();
          await resumeA(customer);
          expect((await splitItems())[0]).toMatchObject({
            status: "requesting",
            errorCode: "provider_unavailable",
            refundId: null,
          });
          if (dispute) {
            await withdraw(payerA);
            await close("lost", payerA);
          }
          later(61);
          await resumeA(admin);
          // Sent once, by the owner; the admin's resume only finds it.
          expect(provider.create).toHaveBeenCalledTimes(1);
          if (dispute) return expectFinanceReview();
          const [a] = await splitItems();
          expect(a).toMatchObject({
            status: "succeeded",
            errorCode: null,
            refundId: `re_${payerA.payment_intent}`,
          });
          expect(await receiptA()).toBe(a.refundAmount);
          expect(await reviewEvents()).toEqual([]);
        }
      );

      it.each([
        { case: "a share not yet sent", sent: false, otherPayer: false },
        { case: "a share sent before", sent: true, otherPayer: false },
        {
          case: "a share not yet sent, while the other payer's dispute has funds withdrawn",
          sent: false,
          otherPayer: true,
        },
      ])(
        "N3: a lost close committed during the owner's provider list sends $case to finance review",
        async ({ sent, otherPayer }) => {
          await splitFunding();
          await reserveSplitCancellation();
          if (sent) {
            lostResponse();
            await resumeA(customer);
            later(2);
          } else distinctRefunds("succeeded");
          provider.beforeList = async () => {
            provider.beforeList = async () => undefined;
            await withdraw(payerA);
            await close("lost", payerA);
            if (otherPayer) await withdraw(payerB);
          };
          await resumeA(customer);
          // A share not yet sent is sent once, by the call in flight; one
          // sent before is only found.
          expect(provider.create).toHaveBeenCalledTimes(1);
          await expectFinanceReview();
        }
      );

      // The same decision on the provider's verified refund events.
      it.each([
        {
          case: "a refund.updated success after its payer's lost close",
          event: "refund.updated",
          status: "succeeded",
          dispute: true,
        },
        {
          case: "a refund.created pending refund after its payer's lost close",
          event: "refund.created",
          status: "pending",
          dispute: true,
        },
        {
          case: "a requires_action refund after its payer's lost close",
          event: "refund.updated",
          status: "requires_action",
          dispute: true,
        },
        {
          case: "a refund.updated success with no dispute (control)",
          event: "refund.updated",
          status: "succeeded",
          dispute: false,
        },
      ])(
        "N3 webhook: $case for a share sent before",
        async ({ event, status, dispute }) => {
          await splitFunding();
          await reserveSplitCancellation();
          lostResponse();
          await resumeA(customer);
          if (dispute) {
            await withdraw(payerA);
            await close("lost", payerA);
          }
          provider.byId[`re_${payerA.payment_intent}`].status = status;
          await refundEvent(event, "evt_native_s08_refund_a_first");
          expect(provider.create).toHaveBeenCalledTimes(1);
          if (dispute) return expectFinanceReview(status);
          const [a] = await splitItems();
          expect(a).toMatchObject({
            status: "succeeded",
            errorCode: null,
            refundId: `re_${payerA.payment_intent}`,
            providerStatus: "succeeded",
          });
          expect(await receiptA()).toBe(a.refundAmount);
          expect(await refundLedger()).toEqual([
            expect.objectContaining({ paymentIntentId: payerA.payment_intent }),
          ]);
          expect(await reviewEvents()).toEqual([]);
        }
      );

      it("N3 webhook: a refund event committed before the owner's in-flight call settles, after the payer's lost close, leaves the share in review", async () => {
        await splitFunding();
        await reserveSplitCancellation();
        distinctRefunds("succeeded");
        const create = provider.create;
        // The dispute is lost while the owner's call reads the provider list.
        provider.beforeList = async () => {
          provider.beforeList = async () => undefined;
          await withdraw(payerA);
          await close("lost", payerA);
        };
        // The provider's refund.created event is processed before the
        // owner's call returns to settle.
        provider.create = vi.fn(async (...args: unknown[]) => {
          const refund = await create(...args);
          await refundEvent(
            "refund.created",
            `evt_created_${refund.id}`,
            refund
          );
          return refund;
        });
        await resumeA(customer);
        expect(provider.create).toHaveBeenCalledTimes(1);
        await expectFinanceReview();
      });

      // A refund that failed or was canceled pays no one, so the share fails
      // as usual after the lost close; it is not sent to finance review.
      it.each([
        { case: "refund.failed", event: "refund.failed", status: "failed" },
        {
          case: "a canceled refund.updated",
          event: "refund.updated",
          status: "canceled",
        },
      ])(
        "N3 webhook: $case after the payer's lost close fails the share as usual",
        async ({ event, status }) => {
          await splitFunding();
          await reserveSplitCancellation();
          lostResponse();
          await resumeA(customer);
          await withdraw(payerA);
          await close("lost", payerA);
          provider.byId[`re_${payerA.payment_intent}`].status = status;
          await refundEvent(event, "evt_native_s08_refund_a_unpaid");
          const [a] = await splitItems();
          expect([a.status, a.errorCode]).toEqual([
            "failed",
            "provider_refund_failed",
          ]);
          expect(await receiptA()).toBe(0);
          expect(await refundLedger()).toEqual([]);
          expect((await reviewEvents()).map(e => e.code)).not.toContain(
            "refund_after_lost_dispute"
          );
        }
      );

      // A share already pending (its refund saved), whose payer's dispute is
      // then lost, goes to finance when its refund succeeds, whether the
      // provider's event or the worker's poll reports it.
      it.each([{ path: "webhook" }, { path: "worker" }])(
        "N3: a pending share whose payer's dispute is then lost goes to finance when its refund succeeds ($path)",
        async ({ path }) => {
          await splitFunding();
          await reserveSplitCancellation();
          distinctRefunds("pending");
          await resumeA(customer);
          expect((await splitItems())[0]).toMatchObject({
            status: "pending",
            refundId: `re_${payerA.payment_intent}`,
          });
          await withdraw(payerA);
          await close("lost", payerA);
          provider.byId[`re_${payerA.payment_intent}`].status = "succeeded";
          if (path === "webhook")
            await refundEvent(
              "refund.updated",
              "evt_native_s08_refund_a_pending"
            );
          else {
            later(10);
            await processPendingSplitRefunds();
          }
          const [a] = await splitItems();
          expect(a).toMatchObject({
            status: "review_required",
            errorCode: "refund_after_lost_dispute",
            refundId: `re_${payerA.payment_intent}`,
            providerStatus: "succeeded",
          });
          expect(await planStatus()).toBe("review_required");
          expect(await receiptA()).toBe(0);
          expect(
            (await refundLedger()).filter(
              row => row.paymentIntentId === payerA.payment_intent
            )
          ).toEqual([]);
          expect(
            (await reviewEvents())
              .filter(event => event.splitId === 501)
              .map(event => event.code)
          ).toEqual(["refund_after_lost_dispute"]);
          expect(sentTo(payerA.payment_intent)).toBe(1);
        }
      );

      it("R5: a lost close after settled refund surfaces finance review without reposting money", async () => {
        await splitFunding();
        await reserveSplitCancellation();
        lostResponse();
        await resumeA(customer);
        await withdraw(payerA);
        await refundEvent("refund.updated", "evt_r5_settled_before_loss");
        const [a] = await splitItems();
        expect(a.status).toBe("succeeded");
        const ledgerBefore = await refundLedger();
        await close("lost", payerA, "evt_r5_lost");
        expect((await splitItems())[0]).toMatchObject({
          status: "review_required",
          errorCode: "refund_after_lost_dispute",
          refundId: a.refundId,
        });
        expect(await planStatus()).toBe("review_required");
        await close("lost", payerA, "evt_r5_lost");
        await close("lost", payerA, "evt_r5_lost_duplicate");
        await resumeA(admin);
        expect(await receiptA()).toBe(a.refundAmount);
        expect(
          (await getSplitRefundCancellation(71, admin)).plan?.items.find(
            i => i.splitId === 501
          )?.refundedAmount
        ).toBe(a.refundAmount);
        expect(await refundLedger()).toEqual(ledgerBefore);
        expect(await reviewEvents()).toHaveLength(1);
      });

      // Only a share refunded through the provider can overlap a lost dispute.
      // A share the chargeback itself settled carries no refund id.
      it("R5: a share settled by its payer's chargeback is not reviewed by later dispute events", async () => {
        await splitFunding();
        await reserveSplitCancellation();
        await withdraw(payerA);
        await close("lost", payerA, "evt_r5_cb_lost");
        distinctRefunds("succeeded");
        later(61);
        await processPendingSplitRefunds();
        const settled = {
          status: "succeeded",
          errorCode: "settled_by_chargeback",
          refundId: null,
        };
        expect((await splitItems())[0]).toMatchObject(settled);
        const ledgerBefore = await refundLedger();
        await close("lost", payerA, "evt_r5_cb_lost_again");
        await deliver(
          "charge.dispute.updated",
          { ...payerA, status: "lost" },
          "evt_r5_cb_updated"
        );
        await close(
          "lost",
          { ...payerA, id: "dp_r5_cb_second" },
          "evt_r5_cb_second"
        );
        expect((await splitItems())[0]).toMatchObject(settled);
        expect(await reviewEvents()).toEqual([]);
        expect(await refundLedger()).toEqual(ledgerBefore);
      });

      // Only a lost dispute sends a settled share to finance; every other
      // dispute event on the payer's collection leaves it settled.
      it("R5: a settled share is not reviewed when its payer's dispute is withdrawn, reinstated and won", async () => {
        await splitFunding();
        await reserveSplitCancellation();
        lostResponse();
        await resumeA(customer);
        await refundEvent("refund.updated", "evt_r5_won_settled");
        const [settled] = await splitItems();
        expect(settled.status).toBe("succeeded");
        const ledgerBefore = await refundLedger();
        await deliver(
          "charge.dispute.created",
          { ...payerA, status: "needs_response" },
          "evt_r5_won_created"
        );
        await withdraw(payerA, "evt_r5_won_withdrawn");
        await deliver(
          "charge.dispute.funds_reinstated",
          { ...payerA, status: "won" },
          "evt_r5_won_reinstated"
        );
        await close("won", payerA, "evt_r5_won_closed");
        expect((await splitItems())[0]).toMatchObject({
          status: "succeeded",
          errorCode: null,
          refundId: settled.refundId,
        });
        expect(await reviewEvents()).toEqual([]);
        expect(await refundLedger()).toEqual(ledgerBefore);
      });

      // Owner decision (20 Dec): a share under review shows its posted refund
      // only when it was reviewed after a lost dispute and the provider has not
      // reported the refund failed or canceled. Otherwise it shows zero.
      const shownRefundA = async () =>
        responseContracts.splitCancellation
          .parse(await getSplitRefundCancellation(71, admin))
          .plan?.items.find(i => i.splitId === 501)?.refundedAmount;

      it("R5: a share reviewed after a lost dispute shows its posted refund until the provider fails it", async () => {
        await splitFunding();
        await reserveSplitCancellation();
        lostResponse();
        await resumeA(customer);
        await refundEvent("refund.updated", "evt_r5_shown_settled");
        const [settled] = await splitItems();
        expect(settled.status).toBe("succeeded");
        await close("lost", payerA, "evt_r5_shown_lost");
        expect((await splitItems())[0]).toMatchObject({
          status: "review_required",
          errorCode: "refund_after_lost_dispute",
        });
        expect(await shownRefundA()).toBe(settled.refundAmount);
        provider.byId[`re_${payerA.payment_intent}`].status = "failed";
        later(61);
        await resumeA(admin);
        expect((await splitItems())[0]).toMatchObject({
          status: "review_required",
          errorCode: "refund_after_lost_dispute",
          providerStatus: "failed",
        });
        expect(await receiptA()).toBe(settled.refundAmount);
        expect(await shownRefundA()).toBe(0);
      });

      it("R5: a share reviewed after a lost dispute shows nothing refunded once the provider reports the refund canceled", async () => {
        await splitFunding();
        await reserveSplitCancellation();
        lostResponse();
        await resumeA(customer);
        await refundEvent("refund.updated", "evt_r5_canceled_settled");
        const [settled] = await splitItems();
        expect(settled.status).toBe("succeeded");
        await close("lost", payerA, "evt_r5_canceled_lost");
        expect(await shownRefundA()).toBe(settled.refundAmount);
        provider.byId[`re_${payerA.payment_intent}`].status = "canceled";
        await refundEvent("refund.updated", "evt_r5_canceled");
        expect((await splitItems())[0]).toMatchObject({
          status: "review_required",
          errorCode: "refund_after_lost_dispute",
          providerStatus: "canceled",
        });
        expect(await receiptA()).toBe(settled.refundAmount);
        expect(await shownRefundA()).toBe(0);
        // The customer reads the same response.
        expect(
          responseContracts.splitCancellation
            .parse(await getSplitRefundCancellation(71, customer))
            .plan?.items.find(i => i.splitId === 501)?.refundedAmount
        ).toBe(0);
      });

      // Payer A's share, refunded and posted, then reviewed after a lost dispute.
      async function reviewedAfterLoss(tag: string) {
        await splitFunding();
        await reserveSplitCancellation();
        lostResponse();
        await resumeA(customer);
        await refundEvent("refund.updated", `evt_n1_${tag}_settled`);
        await close("lost", payerA, `evt_n1_${tag}_lost`);
        const [reviewed] = await splitItems();
        expect(reviewed).toMatchObject({
          status: "review_required",
          errorCode: "refund_after_lost_dispute",
          providerStatus: "succeeded",
        });
        return reviewed;
      }
      const reviewCodes = async () =>
        (await reviewEvents()).map(event => event.code);
      const otherRefund = (id: string) => ({
        ...provider.byId[`re_${payerA.payment_intent}`],
        id,
      });

      it("N1: a conflicting refund event keeps the lost-dispute review and its posted refund, and is reported once per refund", async () => {
        const reviewed = await reviewedAfterLoss("other");
        const ledgerBefore = await refundLedger();
        const other = otherRefund("re_n1_other");
        await refundEvent("refund.created", "evt_n1_other_1", other);
        await refundEvent("refund.updated", "evt_n1_other_2", other);
        // Its failure is not the share's: the posted refund stays shown.
        await refundEvent("refund.failed", "evt_n1_other_3", {
          ...other,
          status: "failed",
        });
        expect((await splitItems())[0]).toEqual(reviewed);
        expect(await planStatus()).toBe("review_required");
        expect(await shownRefundA()).toBe(reviewed.refundAmount);
        expect(await receiptA()).toBe(reviewed.refundAmount);
        expect(await refundLedger()).toEqual(ledgerBefore);
        expect(await reviewEvents()).toEqual([
          expect.objectContaining({ code: "refund_after_lost_dispute" }),
          expect.objectContaining({
            splitId: 501,
            requestId: expect.any(String),
            code: "provider_refund_conflict",
            conflictingRefundId: "re_n1_other",
          }),
        ]);
        await refundEvent(
          "refund.created",
          "evt_n1_second",
          otherRefund("re_n1_second")
        );
        expect(await reviewCodes()).toEqual([
          "refund_after_lost_dispute",
          "provider_refund_conflict",
          "provider_refund_conflict",
        ]);
        // The share's own refund is still followed after the conflict.
        provider.byId[`re_${payerA.payment_intent}`].status = "failed";
        await refundEvent("refund.failed", "evt_n1_own_failed");
        expect((await splitItems())[0]).toMatchObject({
          errorCode: "refund_after_lost_dispute",
          providerStatus: "failed",
        });
        expect(await shownRefundA()).toBe(0);
      });

      it.each([{ path: "webhook" }, { path: "admin" }])(
        "N1: the share's own refund, failed and with changed metadata, keeps the review and shows nothing refunded ($path)",
        async ({ path }) => {
          const reviewed = await reviewedAfterLoss(path);
          const own = provider.byId[`re_${payerA.payment_intent}`];
          own.metadata = { edited: "true" };
          own.status = "failed";
          later(61);
          if (path === "admin") await resumeA(admin);
          else await refundEvent("refund.failed", "evt_n1_own_edited");
          expect((await splitItems())[0]).toMatchObject({
            status: "review_required",
            errorCode: "refund_after_lost_dispute",
            refundId: reviewed.refundId,
            providerStatus: "failed",
          });
          expect(await shownRefundA()).toBe(0);
          expect(await receiptA()).toBe(reviewed.refundAmount);
          expect(await reviewEvents()).toEqual([
            expect.objectContaining({ code: "refund_after_lost_dispute" }),
            expect.objectContaining({
              code: "provider_refund_conflict",
              conflictingRefundId: own.id,
            }),
          ]);
        }
      );

      it("N1: a conflict found by a history read that the lost close overtook keeps the lost-dispute review", async () => {
        await splitFunding();
        await reserveSplitCancellation();
        lostResponse();
        await resumeA(customer);
        const own = provider.refund;
        // The worker's read meets another refund, while the share's own refund
        // settles and the payer's dispute is lost.
        provider.refund = { ...own, id: "re_n1_listed", metadata: {} };
        provider.beforeList = async () => {
          provider.beforeList = async () => undefined;
          await refundEvent("refund.updated", "evt_n1_list_settled", own);
          await close("lost", payerA, "evt_n1_list_lost");
        };
        later(61);
        await resumeA(admin);
        expect((await splitItems())[0]).toMatchObject({
          status: "review_required",
          errorCode: "refund_after_lost_dispute",
          refundId: own.id,
        });
        expect(await shownRefundA()).toBe(own.amount);
        // The provider's own event for the listed refund adds nothing.
        await refundEvent(
          "refund.updated",
          "evt_n1_list_other",
          otherRefund("re_n1_listed")
        );
        expect(await reviewEvents()).toEqual([
          expect.objectContaining({ code: "refund_after_lost_dispute" }),
          expect.objectContaining({
            code: "provider_refund_conflict",
            conflictingRefundId: "re_n1_listed",
          }),
        ]);
      });

      it("N1: an empty history read overtaken by a lost dispute preserves finance evidence", async () => {
        await splitFunding();
        await reserveSplitCancellation();
        lostResponse();
        await resumeA(customer);
        const own = provider.refund;
        provider.history = [];
        provider.beforeList = async () => {
          provider.beforeList = async () => undefined;
          await refundEvent("refund.updated", "evt_n1_empty_settled", own);
          await close("lost", payerA, "evt_n1_empty_lost");
        };
        // Age the request rather than moving the flight past departure.
        await fixture.db
          .update(schema.bookingRefundItems)
          .set({ requestedAt: new Date(Date.now() - 24 * 3600_000) } as any)
          .where(eq(schema.bookingRefundItems.splitId, 501));
        later(61);
        await resumeA(admin);
        expect((await splitItems())[0]).toMatchObject({
          status: "review_required",
          errorCode: "refund_after_lost_dispute",
          refundId: own.id,
        });
        expect(await shownRefundA()).toBe(own.amount);
        expect(await reviewEvents()).toEqual([
          expect.objectContaining({ code: "refund_after_lost_dispute" }),
        ]);
      });

      it.each([
        {
          status: "review_required" as const,
          errorCode: "provider_refund_conflict",
        },
        {
          status: "requesting" as const,
          errorCode: "refund_after_lost_dispute",
        },
      ])(
        "N1: an empty history quarantines $status / $errorCode",
        async state => {
          await splitFunding();
          await reserveSplitCancellation();
          lostResponse();
          await resumeA(customer);
          provider.history = [];
          provider.beforeList = async () => {
            provider.beforeList = async () => undefined;
            await fixture.db
              .update(schema.bookingRefundItems)
              .set(state)
              .where(eq(schema.bookingRefundItems.splitId, 501));
          };
          await fixture.db
            .update(schema.bookingRefundItems)
            .set({ requestedAt: new Date(Date.now() - 24 * 3600_000) } as any)
            .where(eq(schema.bookingRefundItems.splitId, 501));
          later(61);
          await resumeA(admin);
          expect((await splitItems())[0]).toMatchObject({
            status: "review_required",
            errorCode: "unknown_provider_outcome",
          });
          expect(provider.create).toHaveBeenCalledTimes(1);
        }
      );

      it("N1: a corrupt frozen payload cannot erase an existing finance review", async () => {
        const reviewed = await reviewedAfterLoss("corrupt");
        const ledgerBefore = await refundLedger();
        await fixture.db
          .update(schema.bookingRefundItems)
          .set({ requestPayload: "{}" })
          .where(eq(schema.bookingRefundItems.splitId, 501));
        later(61);
        await resumeA(admin);
        await resumeA(admin);
        expect((await splitItems())[0]).toEqual(reviewed);
        expect(await shownRefundA()).toBe(reviewed.refundAmount);
        expect(await refundLedger()).toEqual(ledgerBefore);
        expect(await reviewCodes()).toEqual([
          "refund_after_lost_dispute",
          "invalid_refund_request",
        ]);
        expect(provider.create).toHaveBeenCalledTimes(1);
      });

      it("N1: a corrupt request only permits an authenticated reversal of its own refund", async () => {
        const reviewed = await reviewedAfterLoss("corrupt_webhook");
        const ledgerBefore = await refundLedger();
        await fixture.db
          .update(schema.bookingRefundItems)
          .set({ requestPayload: "{}" })
          .where(eq(schema.bookingRefundItems.splitId, 501));
        const own = provider.byId[`re_${payerA.payment_intent}`];
        await refundEvent("refund.failed", "evt_corrupt_other_failed", {
          ...own,
          id: "re_corrupt_other",
          status: "failed",
        });
        expect(await shownRefundA()).toBe(reviewed.refundAmount);
        own.status = "failed";
        await refundEvent("refund.failed", "evt_corrupt_own_failed");
        await refundEvent("refund.failed", "evt_corrupt_own_redelivery");
        expect((await splitItems())[0]).toMatchObject({
          status: "review_required",
          errorCode: "refund_after_lost_dispute",
          refundId: reviewed.refundId,
          providerStatus: "failed",
        });
        expect(await shownRefundA()).toBe(0);
        expect(await receiptA()).toBe(reviewed.refundAmount);
        expect(await refundLedger()).toEqual(ledgerBefore);
        expect(await reviewCodes()).toEqual([
          "refund_after_lost_dispute",
          "invalid_refund_request",
          "provider_refund_conflict",
        ]);
        expect(provider.create).toHaveBeenCalledTimes(1);
      });

      it("N1: a corrupt pending refund accepts only the own negative terminal outcome", async () => {
        await splitFunding();
        await reserveSplitCancellation();
        lostResponse();
        await resumeA(customer);
        await withdraw(payerA);
        await close("lost", payerA);
        provider.refund.status = "pending";
        await refundEvent("refund.updated", "evt_corrupt_pending");
        const [reviewed] = await splitItems();
        expect(reviewed).toMatchObject({
          status: "review_required",
          errorCode: "refund_after_lost_dispute",
          providerStatus: "pending",
        });
        await fixture.db
          .update(schema.bookingRefundItems)
          .set({ requestPayload: "{}" })
          .where(eq(schema.bookingRefundItems.splitId, 501));
        provider.refund.status = "succeeded";
        await refundEvent("refund.updated", "evt_corrupt_positive");
        expect((await splitItems())[0]).toEqual(reviewed);
        provider.refund.status = "canceled";
        await refundEvent("refund.updated", "evt_corrupt_canceled");
        expect((await splitItems())[0]).toMatchObject({
          status: "review_required",
          errorCode: "refund_after_lost_dispute",
          refundId: reviewed.refundId,
          providerStatus: "canceled",
        });
        expect(await shownRefundA()).toBe(0);
        expect(await receiptA()).toBe(0);
        expect(await refundLedger()).toEqual([]);
        expect(await reviewCodes()).toEqual([
          "refund_after_lost_dispute",
          "invalid_refund_request",
        ]);
        expect(sentTo(payerA.payment_intent)).toBe(1);
      });

      it.each([
        {
          intent: payerA.payment_intent,
          corrupt: true,
          expectedStatus: "failed",
          codes: ["refund_after_lost_dispute", "invalid_refund_request"],
        },
        {
          intent: "pi_foreign",
          corrupt: true,
          expectedStatus: "succeeded",
          codes: [
            "refund_after_lost_dispute",
            "invalid_refund_request",
            "provider_refund_conflict",
          ],
        },
        {
          intent: "pi_foreign",
          corrupt: false,
          expectedStatus: "succeeded",
          codes: ["refund_after_lost_dispute", "provider_refund_conflict"],
        },
      ])(
        "N1: authenticated retrieve retains the ledger ($intent, corrupt=$corrupt)",
        async ({ intent, corrupt, expectedStatus, codes }) => {
          const reviewed = await reviewedAfterLoss("retrieve_race");
          const ledgerBefore = await refundLedger();
          const retrieved: string[] = [];
          provider.beforeRetrieve = async id => {
            retrieved.push(id);
            if (corrupt)
              await fixture.db
                .update(schema.bookingRefundItems)
                .set({ requestPayload: "{}" })
                .where(eq(schema.bookingRefundItems.splitId, 501));
            provider.byId[id] = {
              ...provider.byId[id],
              payment_intent: intent,
              status: "failed",
            };
          };
          later(61);
          await resumeA(admin);
          expect(retrieved).toEqual([reviewed.refundId]);
          expect((await splitItems())[0]).toMatchObject({
            status: "review_required",
            errorCode: "refund_after_lost_dispute",
            refundId: reviewed.refundId,
            providerStatus: expectedStatus,
          });
          expect(await shownRefundA()).toBe(
            expectedStatus === "failed" ? 0 : reviewed.refundAmount
          );
          expect(await receiptA()).toBe(reviewed.refundAmount);
          expect(await refundLedger()).toEqual(ledgerBefore);
          expect(await reviewCodes()).toEqual(codes);
          expect(provider.create).toHaveBeenCalledTimes(1);
        }
      );

      // The same overtaken history read, by what the provider's list holds.
      // `own` is the share's refund; a refund with the share's metadata is a
      // second one made for the same share.
      it.each([
        {
          case: "two other refunds, each reported",
          list: (own: any) => [
            own,
            { ...own, id: "re_n1_first", metadata: {} },
            { ...own, id: "re_n1_second", metadata: {} },
          ],
          reported: ["re_n1_first", "re_n1_second"],
        },
        {
          case: "a second refund for the share after its own",
          list: (own: any) => [own, { ...own, id: "re_n1_twin" }],
          reported: ["re_n1_twin"],
        },
        {
          case: "a second refund for the share before its own",
          list: (own: any) => [{ ...own, id: "re_n1_twin" }, own],
          reported: ["re_n1_twin"],
        },
        {
          case: "a pending refund reported, a canceled and a failed one not",
          list: (own: any) => [
            own,
            ...["canceled", "pending", "failed"].map(status => ({
              ...own,
              id: `re_n1_${status}`,
              status,
              metadata: {},
            })),
          ],
          reported: ["re_n1_pending"],
        },
        {
          case: "as many refunds as one read checks, with nothing to report",
          list: (own: any) => [
            own,
            ...Array.from({ length: 999 }, (_, i) => ({
              ...own,
              id: `re_n1_failed_${i}`,
              status: "failed",
              metadata: {},
            })),
          ],
          reported: [],
        },
        {
          case: "more refunds than one read checks, reported with no refund id",
          list: (own: any) => [
            own,
            ...Array.from({ length: 1000 }, (_, i) => ({
              ...own,
              id: `re_n1_failed_${i}`,
              status: "failed",
              metadata: {},
            })),
          ],
          reported: [null],
        },
      ])(
        "N1: a history read that the lost close overtook finds $case",
        async ({ list, reported }) => {
          await splitFunding();
          await reserveSplitCancellation();
          lostResponse();
          await resumeA(customer);
          const own = provider.refund;
          provider.history = list(own);
          provider.beforeList = async () => {
            provider.beforeList = async () => undefined;
            await refundEvent("refund.updated", "evt_n1_history_settled", own);
            await close("lost", payerA, "evt_n1_history_lost");
          };
          later(61);
          await resumeA(admin);
          expect((await splitItems())[0]).toMatchObject({
            status: "review_required",
            errorCode: "refund_after_lost_dispute",
            refundId: own.id,
          });
          const [finance, ...conflicts] = await reviewEvents();
          expect(finance.code).toBe("refund_after_lost_dispute");
          expect(conflicts).toEqual(
            reported.map(conflictingRefundId =>
              expect.objectContaining({
                splitId: 501,
                code: "provider_refund_conflict",
                conflictingRefundId,
              })
            )
          );
        }
      );

      it("N1: one conflict on two shares is one event per share, each with its own share, tenant and UUID", async () => {
        await splitFunding();
        await reserveSplitCancellation();
        const [booking] = await fixture.db
          .select()
          .from(schema.bookings)
          .where(eq(schema.bookings.id, 71));
        const items = await fixture.db
          .select()
          .from(schema.bookingRefundItems)
          .orderBy(schema.bookingRefundItems.splitId);
        expect(items.map(item => item.splitId)).toEqual([501, 502]);
        // Many ids, so that a malformed UUID cannot pass by chance.
        const refundIds = [
          null,
          ...Array.from({ length: 40 }, (_, i) => `re_${i}`),
        ];
        await fixture.db.transaction(async tx => {
          for (const refundId of refundIds)
            for (const item of items)
              await recordReviewConflict(
                tx as never,
                booking,
                item,
                "provider_refund_conflict",
                refundId
              );
        });
        const rows = await fixture.db
          .select()
          .from(schema.outbox)
          .where(
            eq(schema.outbox.eventType, "booking.split_refund_item_review")
          )
          .orderBy(schema.outbox.id);
        expect(rows.map(row => row.payload)).toEqual(
          refundIds.flatMap(conflictingRefundId =>
            items.map(item => ({
              bookingId: 71,
              splitId: item.splitId,
              requestId: item.id,
              code: "provider_refund_conflict",
              conflictingRefundId,
            }))
          )
        );
        for (const row of rows) {
          expect(row).toMatchObject({
            tenantId: 3,
            aggregateType: "booking",
            aggregateId: "71",
          });
          expect(row.eventId).toMatch(
            /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
          );
        }
      });

      it("N1: an event recorded again under its id leaves the first row as it is, while pending and once published", async () => {
        const eventId = "00000000-0000-8000-8000-0000000000a1";
        const record = (code: string) =>
          fixture.db.transaction(tx =>
            recordEvent(tx, {
              eventId,
              aggregateType: "booking",
              aggregateId: 71,
              tenantId: 3,
              eventType: "booking.split_refund_item_review",
              payload: {
                bookingId: 71,
                splitId: 501,
                requestId: smallId,
                code,
                conflictingRefundId: "re_n1_published",
              },
            })
          );
        const rows = () =>
          fixture.db
            .select()
            .from(schema.outbox)
            .where(eq(schema.outbox.eventId, eventId));
        expect(await record("first")).toBe(eventId);
        const pending = await rows();
        expect(pending).toEqual([
          expect.objectContaining({
            status: "pending",
            payload: expect.objectContaining({ code: "first" }),
          }),
        ]);
        expect(await record("second")).toBe(eventId);
        expect(await rows()).toEqual(pending);
        await fixture.db
          .update(schema.outbox)
          .set({ status: "published", attempts: 1, publishedAt: now })
          .where(eq(schema.outbox.eventId, eventId));
        const published = await rows();
        expect(published).toHaveLength(1);
        expect(await record("third")).toBe(eventId);
        expect(await rows()).toEqual(published);
      });

      it("N1: two events for one conflicting refund, delivered at the same time, are reported once", async () => {
        const reviewed = await reviewedAfterLoss("race");
        const other = otherRefund("re_n1_race");
        let deliveries: Promise<unknown>[] = [];
        // Hold the booking until both deliveries wait for it, so each has
        // already fixed the snapshot it reads from.
        await fixture.db.transaction(async tx => {
          await tx
            .select({ id: schema.bookings.id })
            .from(schema.bookings)
            .where(eq(schema.bookings.id, 71))
            .for("update");
          deliveries = [
            refundEvent("refund.created", "evt_n1_race_1", other),
            refundEvent("refund.updated", "evt_n1_race_2", other),
          ];
          await vi.waitFor(
            async () => {
              const [rows] = (await tx.execute(
                sql`SELECT COUNT(DISTINCT ENGINE_TRANSACTION_ID) AS waiting FROM performance_schema.data_locks WHERE LOCK_STATUS = 'WAITING' AND OBJECT_SCHEMA = DATABASE()`
              )) as unknown as [{ waiting: number }[]];
              expect(Number(rows[0].waiting)).toBe(2);
            },
            { timeout: 5000, interval: 20 }
          );
        });
        await Promise.all(deliveries);
        expect((await splitItems())[0]).toEqual(reviewed);
        expect(await reviewCodes()).toEqual([
          "refund_after_lost_dispute",
          "provider_refund_conflict",
        ]);
      });

      it("N1: a share reviewed for another reason still moves to conflict review", async () => {
        await splitFunding();
        await reserveSplitCancellation();
        lostResponse();
        await resumeA(customer);
        await refundEvent("refund.updated", "evt_n1_reversed_settled");
        provider.byId[`re_${payerA.payment_intent}`].status = "failed";
        await refundEvent("refund.failed", "evt_n1_reversed");
        expect(await reviewCodes()).toEqual(["provider_reversed_refund"]);
        await refundEvent(
          "refund.created",
          "evt_n1_reversed_other",
          otherRefund("re_n1_reversed")
        );
        expect((await splitItems())[0]).toMatchObject({
          status: "review_required",
          errorCode: "provider_refund_conflict",
        });
        expect(await reviewCodes()).toEqual([
          "provider_reversed_refund",
          "provider_refund_conflict",
        ]);
      });

      it("N1: without a lost dispute, a conflicting refund event still sends a settled share to conflict review and shows zero", async () => {
        await splitFunding();
        await reserveSplitCancellation();
        lostResponse();
        await resumeA(customer);
        await refundEvent("refund.updated", "evt_n1_plain_settled");
        await refundEvent(
          "refund.created",
          "evt_n1_plain_other",
          otherRefund("re_n1_plain")
        );
        expect((await splitItems())[0]).toMatchObject({
          status: "review_required",
          errorCode: "provider_refund_conflict",
        });
        expect(await shownRefundA()).toBe(0);
        expect(await reviewCodes()).toEqual(["provider_refund_conflict"]);
      });

      it("R5: a share reviewed because the provider reversed its refund shows nothing refunded", async () => {
        await splitFunding();
        await reserveSplitCancellation();
        lostResponse();
        await resumeA(customer);
        await refundEvent("refund.updated", "evt_r5_reversed_settled");
        const [settled] = await splitItems();
        expect(settled.status).toBe("succeeded");
        expect(await shownRefundA()).toBe(settled.refundAmount);
        provider.byId[`re_${payerA.payment_intent}`].status = "failed";
        await refundEvent("refund.failed", "evt_r5_reversed_failed");
        expect((await splitItems())[0]).toMatchObject({
          status: "review_required",
          errorCode: "provider_reversed_refund",
        });
        expect(await receiptA()).toBe(settled.refundAmount);
        expect(await shownRefundA()).toBe(0);
      });

      it.each(
        ["webhook", "admin"].flatMap(path =>
          ["succeeded", "failed", "canceled", "requires_action"].map(
            status => ({ path, status })
          )
        )
      )(
        "R5: finance review refreshes pending provider evidence via $path to $status without settling",
        async ({ path, status }) => {
          await splitFunding();
          await reserveSplitCancellation();
          lostResponse();
          await resumeA(customer);
          await withdraw(payerA);
          await close("lost", payerA);
          provider.refund.status = "pending";
          await refundEvent("refund.updated", "evt_r5_pending");
          expect((await splitItems())[0].providerStatus).toBe("pending");
          await expect(resumeA(customer)).rejects.toThrow("admin review");
          provider.refund.status = status;
          if (path === "admin") await resumeA(admin);
          else await refundEvent("refund.updated", "evt_r5_success");
          expect((await splitItems())[0]).toMatchObject({
            status: "review_required",
            errorCode: "refund_after_lost_dispute",
            providerStatus: status,
          });
          const visible = responseContracts.splitCancellation.parse(
            await getSplitRefundCancellation(71, admin)
          );
          expect(
            visible.plan?.items.find(i => i.splitId === 501)?.providerStatus
          ).toBe(status);
          expect(
            visible.plan?.items.find(i => i.splitId === 501)?.refundedAmount
          ).toBe(0);
          if (status !== "requires_action") {
            provider.refund.status = "pending";
            await refundEvent("refund.updated", "evt_r5_stale_pending");
            expect((await splitItems())[0].providerStatus).toBe(status);
          }
          if (["failed", "canceled"].includes(status)) {
            provider.refund.status = "succeeded";
            await refundEvent("refund.updated", "evt_r5_stale_success");
            expect((await splitItems())[0].providerStatus).toBe(status);
          }
          expect(await receiptA()).toBe(0);
          expect(await refundLedger()).toEqual([]);
          expect(await reviewEvents()).toHaveLength(1);
          expect(sentTo(payerA.payment_intent)).toBe(1);
        }
      );

      it("R5: concurrent resumes reuse the durable provider key and post one refund", async () => {
        await splitFunding();
        await reserveSplitCancellation();
        let arrived = 0;
        let release!: () => void;
        const barrier = new Promise<void>(resolve => {
          release = resolve;
        });
        provider.beforeList = async () => {
          if (++arrived === 2) release();
          await barrier;
        };
        const commands = new Map<string, any>();
        provider.create = vi.fn(
          async (request: any, options: { idempotencyKey: string }) => {
            if (!commands.has(options.idempotencyKey))
              commands.set(options.idempotencyKey, {
                id: "re_r5_concurrent",
                object: "refund",
                status: "succeeded",
                amount: request.amount,
                currency: "sar",
                payment_intent: request.payment_intent,
                charge: "ch_r5",
                metadata: request.metadata,
              });
            return commands.get(options.idempotencyKey);
          }
        );
        await Promise.all([resumeA(customer), resumeA(admin)]);
        expect(provider.create).toHaveBeenCalledTimes(2);
        expect(commands.size).toBe(1);
        const [a] = await splitItems();
        expect(a.status).toBe("succeeded");
        expect(await receiptA()).toBe(a.refundAmount);
        expect(await refundLedger()).toHaveLength(1);
        expect(provider.create.mock.calls[0][1].idempotencyKey).toBe(
          `split-refund:${provider.create.mock.calls[0][0].metadata.refundRequestId}`
        );
      });

      it("R5: concurrent lost close and verified refund converge on one review without duplicate money", async () => {
        await splitFunding();
        await reserveSplitCancellation();
        lostResponse();
        await resumeA(customer);
        await withdraw(payerA);
        await Promise.all([
          close("lost", payerA, "evt_r5_parallel_loss"),
          refundEvent("refund.updated", "evt_r5_parallel_refund"),
        ]);
        expect((await splitItems())[0]).toMatchObject({
          status: "review_required",
          errorCode: "refund_after_lost_dispute",
        });
        expect(await planStatus()).toBe("review_required");
        const ledger = await refundLedger();
        const refunded = await receiptA();
        expect(ledger.length).toBeLessThanOrEqual(1);
        expect(refunded).toBe(
          ledger.length ? (await splitItems())[0].refundAmount : 0
        );
        await close("lost", payerA, "evt_r5_parallel_loss");
        await refundEvent("refund.updated", "evt_r5_parallel_refund");
        expect(await refundLedger()).toEqual(ledger);
        expect(await receiptA()).toBe(refunded);
        expect(await reviewEvents()).toHaveLength(1);
      });

      // N1 with N3: the worker flags payer A's share while the owner's call
      // reads the provider list, and A's dispute is lost in the same window.
      // The owner's call finds the refund and gives the share the finance
      // code at once, instead of leaving it as an unknown outcome.
      it("N3: a share flagged during the owner's in-flight call, whose payer's dispute is lost meanwhile, gets the finance code at once", async () => {
        await splitFunding();
        await reserveSplitCancellation();
        const [row] = await fixture.db
          .select()
          .from(schema.bookingRefundItems)
          .where(eq(schema.bookingRefundItems.splitId, 501));
        // Old enough for the worker to flag its outcome as unknown; payer B's
        // share is not due.
        await fixture.db
          .update(schema.bookingRefundItems)
          .set({ requestedAt: new Date(Date.now() - 24 * 3600_000) } as any)
          .where(eq(schema.bookingRefundItems.id, row.id));
        await fixture.db
          .update(schema.bookingRefundItems)
          .set({ nextAttemptAt: new Date(Date.now() + 3600_000) })
          .where(eq(schema.bookingRefundItems.splitId, 502));
        const request = JSON.parse(row.requestPayload);
        const refund = {
          id: `re_${payerA.payment_intent}`,
          object: "refund",
          status: "succeeded",
          amount: request.amount,
          currency: "sar",
          payment_intent: payerA.payment_intent,
          charge: `ch_${payerA.payment_intent}`,
          metadata: request.metadata,
        };
        provider.create = vi.fn(async () => {
          throw new Error("The share was sent before; it is never sent again");
        });
        provider.beforeList = async () => {
          provider.beforeList = async () => undefined;
          await fixture.db
            .update(schema.bookingRefundItems)
            .set({ nextAttemptAt: new Date(Date.now() - 1000) })
            .where(eq(schema.bookingRefundItems.id, row.id));
          await expect(processPendingSplitRefunds()).resolves.toEqual({
            scanned: 1,
          });
          await withdraw(payerA);
          await close("lost", payerA);
          provider.refund = refund;
          provider.byId[refund.id] = refund;
        };
        await resumeA(customer);
        const [a] = await splitItems();
        expect(a).toMatchObject({
          status: "review_required",
          errorCode: "refund_after_lost_dispute",
          refundId: refund.id,
          providerStatus: "succeeded",
        });
        expect((await reviewEvents()).map(e => e.code)).toEqual([
          "unknown_provider_outcome",
          "refund_after_lost_dispute",
        ]);
        expect(await planStatus()).toBe("review_required");
        later(61);
        await resumeA(admin);
        expect((await splitItems())[0]).toMatchObject({
          status: "review_required",
          errorCode: "refund_after_lost_dispute",
        });
        expect(await receiptA()).toBe(0);
        expect(await refundLedger()).toEqual([]);
        expect(provider.create).not.toHaveBeenCalled();
      });

      it("a new split cancellation is refused after one payer's lost dispute", async () => {
        await splitFunding();
        const available = await getSplitRefundCancellation(71, customer);
        await withdraw(payerA);
        await close("lost", payerA);
        const preview = await getSplitRefundCancellation(71, customer);
        expect(preview.quote).toBeNull();
        await expect(
          reserveSplitRefundCancellation(
            {
              bookingId: 71,
              quoteHash: available.quote!.quoteHash,
              reason: "requested_by_customer",
            },
            customer
          )
        ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
        expect(provider.create).not.toHaveBeenCalled();
      });
    });

    describe("flight-cancellation order refunds", () => {
      it.each([
        {
          L: 20000,
          status: "succeeded",
          code: "settled_by_chargeback",
          job: "completed",
        },
        {
          L: 5000,
          status: "review_required",
          code: "chargeback_partial_cover",
          job: "review_required",
        },
      ])(
        "a flight cancellation requested after the lost close of L=$L closes its refund as $status with no provider call",
        async ({ L, status, code, job }) => {
          await withdraw({ amount: L });
          await close("lost", { amount: L });
          await requestFlightCancellation(flightCancellation);
          await processFlightCancellations();
          later(61);
          await processFlightCancellations();
          later(200);
          await processFlightCancellations();
          expect(
            (await orderRows()).map(r => [r.amount, r.status, r.errorCode])
          ).toEqual([[20000, status, code]]);
          expect(provider.create).not.toHaveBeenCalled();
          expect(await jobs()).toEqual([{ status: job }]);
          expect(await refundLedger()).toEqual([]);
        }
      );

      it("a lost close before its withdrawal holds the order refund, then settles it", async () => {
        await close("lost");
        await requestFlightCancellation(flightCancellation);
        await processFlightCancellations();
        later(61);
        await processFlightCancellations();
        expect(await orderStates()).toEqual([
          ["queued", "dispute_funds_withdrawn"],
        ]);
        expect(provider.create).not.toHaveBeenCalled();
        await withdraw();
        later(200);
        await processFlightCancellations();
        expect(await orderStates()).toEqual([
          ["succeeded", "settled_by_chargeback"],
        ]);
        expect(await jobs()).toEqual([{ status: "completed" }]);
        expect(provider.create).not.toHaveBeenCalled();
      });
    });

    describe("fail closed", () => {
      it("a corrupt withdrawal amount fails closed instead of sending the refund in full", async () => {
        await reserveQueued(5000);
        const withdrawal = await withdraw();
        await close("lost");
        await fixture.db
          .update(schema.financialLedger)
          .set({ amount: "0.00" })
          .where(eq(schema.financialLedger.stripeEventId, withdrawal));
        later(61);
        await expect(processPendingOrdinaryRefunds()).resolves.toEqual({
          scanned: 1,
          failed: 1,
        });
        await expect(processOrdinaryRefundCancellation(71)).rejects.toThrow(
          /dispute evidence requires reconciliation/
        );
        expect(await ordinaryCommand()).toMatchObject({
          status: "queued",
          amount: 5000,
          requestedAt: null,
        });
        expect(provider.create).not.toHaveBeenCalled();
      });

      it("a saved refund that is not awaiting the dispute outcome fails closed instead of being sent in full", async () => {
        await reserveQueued(5000);
        await withdraw();
        await close("lost");
        // Inconsistent state: reviewed as unknown, yet never requested.
        await fixture.db.update(schema.ordinaryBookingRefunds).set({
          status: "review_required",
          errorCode: "unknown_provider_outcome",
        });
        const before = await ordinaryCommand();
        later(61);
        await expect(processOrdinaryRefundCancellation(71)).rejects.toThrow(
          /not awaiting the dispute outcome/
        );
        expect(await ordinaryCommand()).toEqual(before);
        expect(provider.create).not.toHaveBeenCalled();
      });
    });

    describe("coupons", () => {
      it("a suspended coupon row refuses an exchange quote even without dispute evidence", async () => {
        await fixture.db
          .update(schema.ticketCoupons)
          .set({ status: "S", suspendedFromStatus: "O" })
          .where(eq(schema.ticketCoupons.passengerId, 81));
        await expect(
          quotePaidOrderService(
            {
              bookingId: 71,
              idempotencyKey: "native-s08-exchange-suspended-row",
              offerIds: ["00000000-0000-4000-8000-0000000000aa"],
            },
            9,
            3
          )
        ).rejects.toMatchObject({
          code: "PRECONDITION_FAILED",
          message: expect.stringMatching(
            /Ticket coupons are suspended while a payment dispute has withdrawn/
          ),
        });
      });

      it("a document first issued for a checked-in passenger while funds are withdrawn keeps C as the prior status, and a won close restores it", async () => {
        await checkInPassengers({
          bookingId: 71,
          flightId: 41,
          assignments: [{ passengerId: 82, seatNumber: "12B" }],
          owner,
        });
        await fixture.db
          .delete(schema.ticketCoupons)
          .where(eq(schema.ticketCoupons.passengerId, 82));
        await withdraw();
        const document = await readTicketDocument(71, 82, 9);
        expect(document.legs.map(leg => leg.localCoupon)).toEqual([
          { number: 1, status: "S" },
        ]);
        expect(await coupons()).toEqual([
          { passengerId: 81, status: "S", suspendedFromStatus: "O" },
          { passengerId: 82, status: "S", suspendedFromStatus: "C" },
        ]);
        await close("won");
        expect(await coupons()).toEqual([
          { passengerId: 81, status: "O", suspendedFromStatus: null },
          { passengerId: 82, status: "C", suspendedFromStatus: null },
        ]);
      });
    });

    // Documented limits of S-08, pinned so a change to them is deliberate.
    describe("known limits", () => {
      it("a withdrawal committed between the refund's commit and its provider call is still refunded once", async () => {
        const original = provider.create;
        provider.create = vi.fn(async (...args: unknown[]) => {
          await withdraw();
          return original(...args);
        });
        await createRefund({ bookingId: 71, userId: 9, amount: 5000 }, admin);
        expect(provider.create).toHaveBeenCalledTimes(1);
        expect(await ordinaryCommand()).toMatchObject({
          amount: 5000,
          refundId: "re_native_s08",
        });
      });

      it("getFlightCancellationStatus counts a booking settled by the chargeback as refunded", async () => {
        await withdraw();
        await close("lost");
        await requestFlightCancellation(flightCancellation);
        await processFlightCancellations();
        later(61);
        await processFlightCancellations();
        expect(await getFlightCancellationStatus(41)).toMatchObject({
          completedBookings: 1,
          refundedBookings: 1,
        });
        expect(provider.create).not.toHaveBeenCalled();
      });
    });
  }
);
