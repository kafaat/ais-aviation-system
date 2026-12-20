/**
 * A review flag that commits while a non-admin's split refund resume is in
 * flight (the V4 race from lab receipt ais440-v2). The resume checks for flags
 * before calling the provider; the worker can still flag the share between that
 * check and the settlement. The owner decided (20 Dec 2026) that the share then
 * stays with the admin; the admin's resume settles it from the same verified
 * provider refund, with no new refund.
 *
 * Adapted from the lab's probe (unified-local-lab, ais440-v2). Real MySQL, the
 * CI environment of the native suites; Stripe is a local double.
 */
import { eq } from "drizzle-orm";
import type Stripe from "stripe";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import * as schema from "../../drizzle/schema";
import type { TrpcContext } from "../_core/context";
import {
  createPaidBookingNativeFixture,
  type PaidBookingNativeFixture,
} from "./helpers/paid-booking-native-fixture";

const lab = vi.hoisted(() => ({
  db: null as any,
  refunds: [] as any[],
  create: vi.fn(),
  fail: false,
  // Runs as the provider list is read (pre-reservation window).
  beforeList: (async () => undefined) as () => Promise<unknown>,
  createDelayMs: 0,
  listed: [] as string[],
}));
vi.mock("../db", () => ({ getDb: () => lab.db }));
vi.mock("../stripe", () => ({
  stripe: {
    refunds: {
      create: lab.create,
      retrieve: async (id: string) =>
        structuredClone(lab.refunds.find(r => r.id === id)),
      list: ({ payment_intent }: { payment_intent: string }) => ({
        async *[Symbol.asyncIterator]() {
          lab.listed.push(payment_intent);
          await lab.beforeList();
          for (const refund of lab.refunds)
            if (refund.payment_intent === payment_intent)
              yield structuredClone(refund);
        },
      }),
    },
  },
}));
vi.mock("../_core/middleware/procedure-rate-limit", () => ({
  enforceProcedureRateLimit: vi.fn(),
}));
vi.mock("../services/email.service", () => ({
  sendRefundConfirmation: vi.fn(),
}));
vi.mock("../services/metrics.service", () => ({ trackRefundIssued: vi.fn() }));
vi.mock("../services/notification.service", () => ({
  notifyRefundProcessed: vi.fn(),
  createNotification: vi.fn(),
}));

import { refundsRouter } from "../routers/refunds";

const nativeDescribe =
  process.env.AIS_DISPOSABLE_DATABASE === "true" &&
  process.env.NODE_ENV === "test" &&
  process.env.DATABASE_URL
    ? describe
    : describe.skip;

type Actor = { id: number; role: string; tenantId: number | null };
const AIRLINE = 3; // the fixture's tenant
const personal: Actor = { id: 9, role: "user", tenantId: null };
const admin: Actor = { id: 2, role: "admin", tenantId: null };

function callerFor(actor: Actor) {
  return refundsRouter.createCaller({
    user: {
      ...actor,
      name: `User ${actor.id}`,
      email: `user${actor.id}@example.invalid`,
    } as NonNullable<TrpcContext["user"]>,
    authMethod: "cookie",
    tenantId: actor.tenantId,
    req: {
      headers: { "x-request-id": "split-flag-race" },
      ip: "127.0.0.1",
    } as unknown as TrpcContext["req"],
    res: {} as TrpcContext["res"],
  });
}

nativeDescribe.sequential(
  "split refund: a review flag that lands during an owner resume",
  () => {
    let fixture: PaidBookingNativeFixture;
    const db = () => fixture.db;
    const setUserTenant = (id: number, tenantId: number | null) =>
      db()
        .update(schema.users)
        .set({ tenantId })
        .where(eq(schema.users.id, id));

    beforeAll(async () => {
      fixture = await createPaidBookingNativeFixture("ais_api_process");
    }, 60000);
    afterAll(async () => {
      await fixture?.close();
    });
    beforeEach(async () => {
      await fixture.reset();
      await fixture.seed();
      lab.db = fixture.db;
      lab.refunds = [];
      lab.fail = false;
      lab.createDelayMs = 0;
      lab.listed = [];
      lab.beforeList = async () => undefined;
      lab.create
        .mockReset()
        .mockImplementation(
          async (
            request: Stripe.RefundCreateParams,
            options: { idempotencyKey: string }
          ) => {
            if (lab.createDelayMs)
              await new Promise(r => setTimeout(r, lab.createDelayMs));
            if (lab.fail) throw new Error("socket hang up");
            let refund = lab.refunds.find(
              r => r.idempotencyKey === options?.idempotencyKey
            );
            if (!refund) {
              refund = {
                id: `re_lab_${lab.refunds.length + 1}`,
                object: "refund",
                idempotencyKey: options?.idempotencyKey,
                status: "pending",
                amount: request.amount,
                currency: "sar",
                payment_intent: request.payment_intent,
                charge: `ch_${request.payment_intent}`,
                metadata: request.metadata,
                reason: request.reason,
                created: Math.floor(Date.now() / 1000),
              };
              lab.refunds.push(refund);
            }
            return structuredClone(refund);
          }
        );
      // Other actors and a second airline.
      await db().insert(schema.tenants).values({
        id: 8,
        slug: "lab-other-airline",
        name: "Lab other airline",
        status: "active",
      });
      await db()
        .insert(schema.users)
        .values(
          [
            [12, null, "user"],
            [10, 8, "user"],
            [20, AIRLINE, "finance"],
            [21, AIRLINE, "airline_admin"],
            [2, null, "admin"],
          ].map(([id, tenantId, role]) => ({
            id: id as number,
            openId: `lab-user-${id}`,
            tenantId: tenantId as number | null,
            role: role as any,
            name: `Lab ${id}`,
            email: `lab${id}@example.invalid`,
          }))
        );
      await db()
        .update(schema.bookings)
        .set({
          status: "confirmed",
          paymentStatus: "paid",
          seatsReserved: true,
          stripePaymentIntentId: "pi_native_cancellation",
        })
        .where(eq(schema.bookings.id, 71));
      await db()
        .update(schema.flights)
        .set({ economyAvailable: 6 })
        .where(eq(schema.flights.id, 41));
      await db().insert(schema.paymentReceipts).values({
        paymentIntentId: "pi_native_cancellation",
        bookingId: 71,
        targetId: 71,
        userId: 9,
        kind: "booking",
        amount: 20000,
        refundedAmount: 0,
        currency: "SAR",
        settlementStatus: "applied",
      });
      // The owner is a personal account unless a case says otherwise.
      await setUserTenant(9, null);
    }, 40000);

    async function seedSplit() {
      await db().delete(schema.paymentReceipts);
      await db()
        .update(schema.bookings)
        .set({ stripePaymentIntentId: "pi_lab_split_2" })
        .where(eq(schema.bookings.id, 71));
      await db()
        .insert(schema.paymentSplits)
        .values(
          [8000, 12000].map((amount, n) => ({
            id: n + 1,
            bookingId: 71,
            amount,
            percentage: n ? "60.00" : "40.00",
            status: "paid" as const,
            payerName: `Payer ${n + 1}`,
            payerEmail: `p${n + 1}@example.invalid`,
            stripePaymentIntentId: `pi_lab_split_${n + 1}`,
            paymentToken: `lab-split-token-${n + 1}`,
            expiresAt: new Date("2030-06-01T00:00:00Z"),
          })) as any
        );
      await db()
        .insert(schema.paymentReceipts)
        .values(
          [8000, 12000].map((amount, n) => ({
            paymentIntentId: `pi_lab_split_${n + 1}`,
            kind: "split_payment" as const,
            bookingId: 71,
            userId: 9,
            targetId: n + 1,
            amount,
            currency: "SAR",
            refundedAmount: 0,
            settlementStatus: "applied" as const,
          }))
        );
    }

    async function cancelSplitAndFlag(flagSplitIds: number[]) {
      await seedSplit();
      const owner = callerFor(personal);
      const quote = (await owner.splitCancellation({ bookingId: 71 })).quote!;
      await owner.cancelSplitBooking({
        bookingId: 71,
        quoteHash: quote.quoteHash,
      });
      const items = await db().select().from(schema.bookingRefundItems);
      for (const item of items.filter(i => flagSplitIds.includes(i.splitId)))
        await db()
          .update(schema.bookingRefundItems)
          .set({
            status: "review_required",
            errorCode: "unknown_provider_outcome",
            requestedAt: new Date(Date.now() - 24 * 3600_000),
          } as any)
          .where(eq(schema.bookingRefundItems.id, item.id));
      return { owner, items };
    }
    const matching = (item: any) => ({
      id: `re_lab_flagged_${item.splitId}`,
      object: "refund",
      status: "succeeded",
      amount: item.refundAmount,
      currency: "sar",
      payment_intent: item.paymentIntentId,
      charge: `ch_${item.paymentIntentId}`,
      metadata: {
        purpose: "split_cancellation",
        bookingId: String(item.bookingId),
        planId: item.planId,
        refundRequestId: item.id,
        splitId: String(item.splitId),
      },
      created: Math.floor(Date.now() / 1000),
    });
    const itemRows = async () =>
      (await db().select().from(schema.bookingRefundItems)).map(i => ({
        splitId: i.splitId,
        status: i.status,
        errorCode: i.errorCode,
      }));

    it("leaves a share flagged during an owner's in-flight resume to the admin", async () => {
      const { owner, items } = await cancelSplitAndFlag([]);
      const share = items.find(i => i.splitId === 1)!;
      // An older request, so the worker's 23 h rule applies to it.
      await db()
        .update(schema.bookingRefundItems)
        .set({ requestedAt: new Date(Date.now() - 24 * 3600_000) } as any)
        .where(eq(schema.bookingRefundItems.id, share.id));
      // While the owner's call reads the provider list, the worker's flag
      // commits, and a matching refund becomes visible to that list.
      lab.beforeList = async () => {
        lab.beforeList = async () => undefined;
        await db()
          .update(schema.bookingRefundItems)
          .set({
            status: "review_required",
            errorCode: "unknown_provider_outcome",
          } as any)
          .where(eq(schema.bookingRefundItems.id, share.id));
        lab.refunds.push(matching(share));
      };

      await owner.resumeSplitCancellation({ bookingId: 71, splitId: 1 });

      expect(lab.create).not.toHaveBeenCalled();
      expect((await itemRows()).find(r => r.splitId === 1)).toMatchObject({
        status: "review_required",
        errorCode: "unknown_provider_outcome",
      });
      const receipt = async () =>
        (await db().select().from(schema.paymentReceipts)).find(
          r => r.paymentIntentId === "pi_lab_split_1"
        );
      expect((await receipt())?.refundedAmount).toBe(0);

      // The admin's resume settles it from the same verified refund.
      await callerFor(admin).resumeSplitCancellation({
        bookingId: 71,
        splitId: 1,
      });
      expect(lab.create).not.toHaveBeenCalled();
      expect((await itemRows()).find(r => r.splitId === 1)).toMatchObject({
        status: "succeeded",
        errorCode: null,
      });
      expect((await receipt())?.refundedAmount).toBe(8000);
    }, 60000);

    it("still lets the admin's own in-flight resume settle a share flagged meanwhile", async () => {
      const { items } = await cancelSplitAndFlag([]);
      const share = items.find(i => i.splitId === 1)!;
      await db()
        .update(schema.bookingRefundItems)
        .set({ requestedAt: new Date(Date.now() - 24 * 3600_000) } as any)
        .where(eq(schema.bookingRefundItems.id, share.id));
      lab.beforeList = async () => {
        lab.beforeList = async () => undefined;
        await db()
          .update(schema.bookingRefundItems)
          .set({
            status: "review_required",
            errorCode: "unknown_provider_outcome",
          } as any)
          .where(eq(schema.bookingRefundItems.id, share.id));
        lab.refunds.push(matching(share));
      };

      await callerFor(admin).resumeSplitCancellation({
        bookingId: 71,
        splitId: 1,
      });

      expect(lab.create).not.toHaveBeenCalled();
      expect((await itemRows()).find(r => r.splitId === 1)).toMatchObject({
        status: "succeeded",
        errorCode: null,
      });
    }, 60000);
  }
);
