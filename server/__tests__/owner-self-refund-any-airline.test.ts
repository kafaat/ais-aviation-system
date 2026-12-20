import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Stripe from "stripe";
import type { TrpcContext } from "../_core/context";
import { transactionMemory } from "./helpers/transaction-memory";

/**
 * Owner decision: a personal account (no airline) may cancel and refund its
 * own booking on any airline, the purchaser semantics of
 * purchaserBookingCondition. The airline's policy and fees still apply and the
 * money returns to the original payment intent. Everyone else stays refused.
 * Each call goes through refundsRouter with the actor tenant taken from the
 * authenticated context, as in production.
 */
const boundary = vi.hoisted(() => ({
  db: null as any,
  status: "pending" as string,
  refunds: [] as any[],
  create: vi.fn(),
  listed: [] as string[],
  beforeList: (() => undefined) as () => void,
  // A transport failure before the provider saw the request.
  fail: false,
  // Runs after each assertTenantOperational call that passed.
  afterTenantCheck: (() => undefined) as () => void,
}));
vi.mock("../db", () => ({ getDb: () => boundary.db }));
// Pass-through, with a hook to land a suspension right after a check passed.
vi.mock("../services/tenant.service", async importOriginal => {
  const actual =
    await importOriginal<typeof import("../services/tenant.service")>();
  return {
    ...actual,
    assertTenantOperational: async (
      ...args: Parameters<typeof actual.assertTenantOperational>
    ) => {
      await actual.assertTenantOperational(...args);
      boundary.afterTenantCheck();
    },
  };
});
vi.mock("../stripe", () => ({
  stripe: {
    refunds: {
      create: boundary.create,
      retrieve: async (id: string) =>
        structuredClone(boundary.refunds.find(r => r.id === id)),
      list: ({ payment_intent }: { payment_intent: string }) => ({
        async *[Symbol.asyncIterator]() {
          boundary.listed.push(payment_intent);
          boundary.beforeList();
          for (const refund of boundary.refunds)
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
import { processStripeEvent } from "../webhooks/stripe";
import { createRefund } from "../services/refunds.service";
import { processPendingSplitRefunds } from "../services/split-refund.service";
import { processPendingOrdinaryRefunds } from "../services/ordinary-refund.service";

type Actor = { id: number; role: string; tenantId: number | null };
let fixture: ReturnType<typeof transactionMemory>;

const AIRLINE = 7;
const personalOwner: Actor = { id: 9, role: "user", tenantId: null };
const anotherPersonal: Actor = { id: 12, role: "user", tenantId: null };
const otherAirlineUser: Actor = { id: 10, role: "user", tenantId: 8 };
const movedOwner: Actor = { id: 9, role: "user", tenantId: 8 };
const finance: Actor = { id: 20, role: "finance", tenantId: AIRLINE };
const airlineAdmin: Actor = {
  id: 21,
  role: "airline_admin",
  tenantId: AIRLINE,
};
const ANY_HASH = "a".repeat(64);

type Caller = ReturnType<typeof callerFor>;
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
      headers: { "x-request-id": "owner-self-refund" },
      ip: "127.0.0.1",
    } as unknown as TrpcContext["req"],
    res: {} as TrpcContext["res"],
  });
}

const booking = () => fixture.rows("bookings")[0];
async function event(id: string, type: string, object: object) {
  await fixture.db.transaction((tx: any) =>
    processStripeEvent(tx, { id, type, data: { object } } as any)
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  boundary.status = "pending";
  boundary.refunds = [];
  boundary.listed = [];
  boundary.beforeList = () => undefined;
  boundary.fail = false;
  boundary.afterTenantCheck = () => undefined;
  boundary.create.mockImplementation(
    async (
      request: Stripe.RefundCreateParams,
      options: { idempotencyKey: string }
    ) => {
      if (boundary.fail) throw new Error("socket hang up");
      let refund = boundary.refunds.find(
        r => r.idempotencyKey === options.idempotencyKey
      );
      if (!refund) {
        refund = {
          id: `re_${boundary.refunds.length + 1}`,
          object: "refund",
          idempotencyKey: options.idempotencyKey,
          status: boundary.status,
          amount: request.amount,
          currency: "sar",
          payment_intent: request.payment_intent,
          charge: `ch_${request.payment_intent}`,
          metadata: request.metadata,
          reason: request.reason,
          created: Math.floor(Date.now() / 1000),
        };
        boundary.refunds.push(refund);
      }
      return structuredClone(refund);
    }
  );
});
afterEach(() => vi.useRealTimers());

/** One paid booking on airline 7, collected on its original intent. */
function seedOrdinary(
  bookingOverrides: Record<string, unknown> = {},
  extra: Record<string, any[]> = {}
) {
  vi.setSystemTime(new Date("2030-11-04T12:00:00Z"));
  fixture = transactionMemory({
    tenants: [{ id: AIRLINE, status: "active" }],
    bookings: [
      {
        id: 7,
        userId: 9,
        tenantId: AIRLINE,
        flightId: 4,
        bookingReference: "OWNER7",
        pnr: "OWNER7",
        status: "confirmed",
        paymentStatus: "paid",
        totalAmount: 10000,
        cabinClass: "economy",
        numberOfPassengers: 1,
        seatsReserved: true,
        stripePaymentIntentId: "pi_original",
        checkedIn: false,
        ...bookingOverrides,
      },
    ],
    flights: [
      {
        id: 4,
        tenantId: AIRLINE,
        airlineId: 2,
        status: "scheduled",
        economyAvailable: 4,
        businessAvailable: 5,
        departureTime: new Date("2030-11-06T12:00:00Z"),
        dcsClosedAt: null,
      },
    ],
    payment_receipts: [
      {
        paymentIntentId: "pi_original",
        bookingId: 7,
        targetId: 7,
        userId: 9,
        kind: "booking",
        amount: 10000,
        refundedAmount: 0,
        currency: "SAR",
        settlementStatus: "applied",
      },
    ],
    payments: [
      {
        id: 1,
        bookingId: 7,
        stripePaymentIntentId: "pi_original",
        amount: 10000,
        status: "completed",
      },
    ],
    ticket_coupons: [
      {
        id: 1,
        bookingId: 7,
        passengerId: 1,
        ticketNumber: "TICKET7",
        flightId: 4,
        couponNumber: 1,
        status: "O",
      },
    ],
    passengers: [{ id: 1, bookingId: 7, seatNumber: "12A" }],
    seat_inventory: [
      {
        id: 1,
        flightId: 4,
        bookingId: 7,
        passengerId: 1,
        status: "occupied",
        checkInNonce: null,
        boardingPassIssued: false,
      },
    ],
    ...extra,
  });
  boundary.db = fixture.db;
}

/** The same booking on a nonrefundable fare: the quote is a zero refund. */
function seedNonrefundable() {
  seedOrdinary(
    { fareClassId: 31 },
    {
      fare_classes: [
        { id: 31, airlineId: 2, code: "N", refundable: false, active: true },
      ],
      flight_fare_class_inventory: [
        { id: 1, flightId: 4, fareClassId: 31, availableSeats: 4, capacity: 5 },
      ],
      booking_fare_components: [
        {
          id: 1,
          bookingId: 7,
          tenantId: AIRLINE,
          flightId: 4,
          componentType: "base_fare",
          amount: 10000,
          currency: "SAR",
        },
      ],
    }
  );
}

/** A booking on airline 7 funded by two payers' split payments. */
function seedSplit() {
  vi.setSystemTime(new Date("2026-09-11T12:00:00Z"));
  fixture = transactionMemory({
    tenants: [{ id: AIRLINE, status: "active" }],
    bookings: [
      {
        id: 7,
        userId: 9,
        tenantId: AIRLINE,
        flightId: 4,
        bookingReference: "SPLIT7",
        pnr: "SPLIT7",
        totalAmount: 10001,
        status: "confirmed",
        paymentStatus: "paid",
        seatsReserved: true,
        cabinClass: "economy",
        numberOfPassengers: 1,
        checkedIn: false,
        stripePaymentIntentId: "pi_2",
      },
    ],
    flights: [4, 5].map(id => ({
      id,
      tenantId: AIRLINE,
      airlineId: 2,
      economyAvailable: 4,
      status: "scheduled",
      departureTime: new Date(`2026-09-${id === 4 ? "17" : "16"}T12:00:00Z`),
    })),
    booking_segments: [4, 5].map(flightId => ({
      id: flightId,
      bookingId: 7,
      flightId,
      seatsReserved: true,
      status: "confirmed",
    })),
    payment_splits: [4001, 6000].map((amount, n) => ({
      id: n + 1,
      bookingId: 7,
      amount,
      status: "paid",
      payerName: `Payer ${n + 1}`,
      payerEmail: `p${n}@example.invalid`,
      stripePaymentIntentId: `pi_${n + 1}`,
    })),
    payment_receipts: [4001, 6000].map((amount, n) => ({
      paymentIntentId: `pi_${n + 1}`,
      kind: "split_payment",
      bookingId: 7,
      userId: 9,
      targetId: n + 1,
      amount,
      currency: "SAR",
      refundedAmount: 0,
      settlementStatus: "applied",
    })),
    ndc_orders: [{ id: 1, bookingId: 7, status: "confirmed" }],
    booking_ancillaries: [{ id: 1, bookingId: 7, status: "active" }],
    seat_inventory: [
      { id: 1, bookingId: 7, passengerId: 1, status: "occupied" },
    ],
    passengers: [{ id: 1, bookingId: 7, seatNumber: "1A" }],
  });
  boundary.db = fixture.db;
}

async function outcome(promise: unknown) {
  try {
    await promise;
    return "ok";
  } catch (error) {
    return (error as { code?: string }).code ?? "UNKNOWN";
  }
}

describe("a personal account owner on an airline booking", () => {
  it.each([
    [
      "ordinary",
      seedOrdinary,
      {
        checkRefundable: (c: Caller) => c.checkRefundable({ bookingId: 7 }),
        calculateCancellationFee: (c: Caller) =>
          c.calculateCancellationFee({ bookingId: 7 }),
        // A stale quote stops the command after the owner check.
        create: (c: Caller) =>
          c.create({ bookingId: 7, quoteHash: "f".repeat(64) }),
        cancelWithoutRefund: (c: Caller) =>
          c.cancelWithoutRefund({
            bookingId: 7,
            quoteHash: ANY_HASH,
            confirmNoRefund: true,
            reason: "requested_by_customer",
          }),
        cancellationReceipt: (c: Caller) =>
          c.cancellationReceipt({ bookingId: 7 }),
      },
    ],
    [
      "split",
      seedSplit,
      {
        splitCancellation: (c: Caller) => c.splitCancellation({ bookingId: 7 }),
        cancelSplitBooking: (c: Caller) =>
          c.cancelSplitBooking({ bookingId: 7, quoteHash: ANY_HASH }),
        resumeSplitCancellation: (c: Caller) =>
          c.resumeSplitCancellation({ bookingId: 7, splitId: 1 }),
      },
    ],
  ] as const)(
    "passes the owner check on every %s owner path",
    async (_kind, seed, paths) => {
      seed();
      const owner = callerFor(personalOwner);
      const refused: string[] = [];
      for (const [path, call] of Object.entries(paths))
        if ((await outcome(call(owner))) === "NOT_FOUND") refused.push(path);
      expect(refused).toEqual([]);
      expect(boundary.create).not.toHaveBeenCalled();
    }
  );

  it("previews, cancels and refunds to the original intent at the airline's quoted amount", async () => {
    seedOrdinary();
    const owner = callerFor(personalOwner);
    await expect(owner.checkRefundable({ bookingId: 7 })).resolves.toEqual({
      refundable: true,
    });
    const quote = await owner.calculateCancellationFee({ bookingId: 7 });
    expect(quote).toMatchObject({
      totalAmount: 10000,
      cancellationFee: 5000,
      refundAmount: 5000,
    });

    const result = await owner.create({
      bookingId: 7,
      quoteHash: quote.quoteHash,
    });

    expect(result).toMatchObject({
      success: true,
      amount: quote.refundAmount,
      status: "pending",
    });
    expect(boundary.create).toHaveBeenCalledTimes(1);
    expect(boundary.create.mock.calls[0][0]).toMatchObject({
      payment_intent: "pi_original",
      amount: quote.refundAmount,
      reason: "requested_by_customer",
    });
    const [refund] = boundary.refunds;
    refund.status = "succeeded";
    await event("evt_owner_refund", "refund.updated", refund);
    await event("evt_owner_charge", "charge.refunded", {
      id: "ch_pi_original",
      payment_intent: "pi_original",
      amount: 10000,
      amount_refunded: quote.refundAmount,
      currency: "sar",
    });
    expect(booking()).toMatchObject({
      status: "cancelled",
      paymentStatus: "paid",
      seatsReserved: false,
    });
    expect(fixture.rows("payment_receipts")[0]).toMatchObject({
      paymentIntentId: "pi_original",
      refundedAmount: quote.refundAmount,
    });
    expect(fixture.rows("ordinary_booking_refunds")[0]).toMatchObject({
      paymentIntentId: "pi_original",
      actorId: 9,
      amount: quote.refundAmount,
      status: "succeeded",
    });
    expect(
      fixture.rows("ordinary_booking_refunds")[0].completedAt
    ).toBeInstanceOf(Date);
    expect(fixture.rows("financial_ledger")).toHaveLength(1);
    expect(fixture.rows("ticket_coupons")[0].status).toBe("V");
  });

  it("confirms a zero-refund cancellation and reads its receipt", async () => {
    seedNonrefundable();
    const owner = callerFor(personalOwner);
    const quote = await owner.calculateCancellationFee({ bookingId: 7 });
    expect(quote).toMatchObject({
      refundAmount: 0,
      policyReason: "nonrefundable_fare",
    });
    const receipt = await owner.cancelWithoutRefund({
      bookingId: 7,
      quoteHash: quote.quoteHash,
      confirmNoRefund: true,
      reason: "requested_by_customer",
    });
    expect(receipt).toMatchObject({
      bookingId: 7,
      status: "cancelled_without_refund",
      refundAmount: 0,
    });
    await expect(owner.cancellationReceipt({ bookingId: 7 })).resolves.toEqual(
      receipt
    );
    expect(booking().status).toBe("cancelled");
    expect(boundary.create).not.toHaveBeenCalled();
  });

  it("previews, cancels and resumes split payer refunds to each original intent", async () => {
    seedSplit();
    const owner = callerFor(personalOwner);
    const preview = await owner.splitCancellation({ bookingId: 7 });
    const quote = preview.quote!;
    expect(quote).toMatchObject({ totalAmount: 10001, refundAmount: 7501 });
    await owner.cancelSplitBooking({
      bookingId: 7,
      quoteHash: quote.quoteHash,
    });
    expect(fixture.rows("booking_refund_plans")[0]).toMatchObject({
      actorId: 9,
      refundAmount: 7501,
    });
    await owner.resumeSplitCancellation({ bookingId: 7, splitId: 1 });
    await owner.resumeSplitCancellation({ bookingId: 7, splitId: 2 });
    expect(
      boundary.create.mock.calls
        .map(([request]) => [request.payment_intent, request.amount])
        .sort()
    ).toEqual(
      // Each payer's share goes back to that payer's own original intent.
      quote.items
        .map(item => [
          fixture.rows("payment_splits").find(s => s.id === item.splitId)!
            .stripePaymentIntentId,
          item.refundAmount,
        ])
        .sort()
    );
    expect(booking().status).toBe("cancelled");
  });
});

describe("refusals that stay in place", () => {
  type Probe = [string, (caller: Caller) => unknown];
  const probes: Probe[] = [
    ["checkRefundable", c => c.checkRefundable({ bookingId: 7 })],
    [
      "calculateCancellationFee",
      c => c.calculateCancellationFee({ bookingId: 7 }),
    ],
    ["create", c => c.create({ bookingId: 7 })],
    [
      "cancelWithoutRefund",
      c =>
        c.cancelWithoutRefund({
          bookingId: 7,
          quoteHash: ANY_HASH,
          confirmNoRefund: true,
          reason: "requested_by_customer",
        }),
    ],
    ["cancellationReceipt", c => c.cancellationReceipt({ bookingId: 7 })],
    ["splitCancellation", c => c.splitCancellation({ bookingId: 7 })],
    [
      "cancelSplitBooking",
      c => c.cancelSplitBooking({ bookingId: 7, quoteHash: ANY_HASH }),
    ],
    [
      "resumeSplitCancellation",
      c => c.resumeSplitCancellation({ bookingId: 7, splitId: 1 }),
    ],
  ];

  it.each([
    { name: "another account's booking", actor: anotherPersonal },
    { name: "another airline's user", actor: otherAirlineUser },
    { name: "a purchaser moved to airline 8", actor: movedOwner },
    { name: "airline finance staff", actor: finance },
    { name: "an airline administrator", actor: airlineAdmin },
  ])(
    "refuses $name on every owner path without state or provider changes",
    async ({ actor }) => {
      seedOrdinary();
      const before = structuredClone(fixture.rows("bookings"));
      const caller = callerFor(actor);
      for (const [path, call] of probes)
        await expect(call(caller), path).rejects.toMatchObject({
          code: "NOT_FOUND",
        });
      expect(fixture.rows("bookings")).toEqual(before);
      expect(fixture.rows("ordinary_booking_refunds")).toHaveLength(0);
      expect(fixture.rows("booking_refund_plans")).toHaveLength(0);
      expect(boundary.create).not.toHaveBeenCalled();
    }
  );

  it("keeps refusing an airline user on a booking with no airline, as today", async () => {
    seedOrdinary({ tenantId: null });
    const caller = callerFor({ id: 9, role: "user", tenantId: AIRLINE });
    for (const [path, call] of probes)
      await expect(call(caller), path).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
    expect(boundary.create).not.toHaveBeenCalled();
  });

  it("refuses the personal owner's amount override", async () => {
    seedOrdinary();
    await expect(
      callerFor(personalOwner).create({ bookingId: 7, amount: 10000 })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(boundary.create).not.toHaveBeenCalled();
    expect(booking().status).toBe("confirmed");
  });

  it("refuses an unpaid booking to its personal owner", async () => {
    seedOrdinary({ status: "pending", paymentStatus: "pending" });
    const owner = callerFor(personalOwner);
    await expect(owner.checkRefundable({ bookingId: 7 })).resolves.toEqual({
      refundable: false,
      reason: "Booking is not paid",
    });
    await expect(owner.create({ bookingId: 7 })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Cannot refund unpaid booking",
    });
    await expect(
      owner.cancelWithoutRefund({
        bookingId: 7,
        quoteHash: ANY_HASH,
        confirmNoRefund: true,
        reason: "requested_by_customer",
      })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(boundary.create).not.toHaveBeenCalled();
    expect(booking().status).toBe("pending");
  });

  it("keeps the quote binding and departure closure for the personal owner", async () => {
    seedOrdinary();
    const owner = callerFor(personalOwner);
    await expect(
      owner.create({ bookingId: 7, quoteHash: "f".repeat(64) })
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("quote changed"),
    });
    fixture.rows("flights")[0].dcsClosedAt = new Date();
    await expect(owner.create({ bookingId: 7 })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    expect(boundary.create).not.toHaveBeenCalled();
    expect(booking().status).toBe("confirmed");
    expect(fixture.rows("ordinary_booking_refunds")).toHaveLength(0);
  });

  it("keeps the platform administrator's preview of any owner's booking", async () => {
    seedOrdinary();
    await expect(
      callerFor({ id: 2, role: "admin", tenantId: null }).checkRefundable({
        bookingId: 7,
      })
    ).resolves.toEqual({ refundable: true });
  });
});

// Owner decision: self-service refunds need the booking's airline to be
// operational, the check booking creation uses (assertTenantOperational).
// Refunds on a suspended airline's bookings stay with the platform admin. A
// suspended airline's own users authenticate as anonymous, so a tenanted
// owner reaches these services only directly, never through the router.
describe("a suspended airline", () => {
  const SUSPENDED = {
    code: "FORBIDDEN",
    message: "Airline tenant is not active",
  };
  const setAirline = (status: "active" | "suspended") => {
    fixture.rows("tenants")[0].status = status;
  };
  function expectNothingMoved() {
    expect(boundary.create).not.toHaveBeenCalled();
    expect(boundary.listed).toEqual([]);
    expect(fixture.rows("ordinary_booking_refunds")).toHaveLength(0);
    expect(fixture.rows("booking_refund_plans")).toHaveLength(0);
    expect(booking().status).toBe("confirmed");
  }

  it.each([
    ["checkRefundable", (c: Caller) => c.checkRefundable({ bookingId: 7 })],
    [
      "calculateCancellationFee",
      (c: Caller) => c.calculateCancellationFee({ bookingId: 7 }),
    ],
    ["create", (c: Caller) => c.create({ bookingId: 7 })],
  ] as const)(
    "refuses the personal owner's %s while suspended and allows it once operational",
    async (_path, call) => {
      seedOrdinary();
      setAirline("suspended");
      const owner = callerFor(personalOwner);
      await expect(call(owner)).rejects.toMatchObject(SUSPENDED);
      expectNothingMoved();
      setAirline("active");
      await expect(call(owner)).resolves.toBeTruthy();
    }
  );

  it("refuses the zero-refund cancellation while suspended, keeping receipts readable", async () => {
    seedNonrefundable();
    const owner = callerFor(personalOwner);
    const quote = await owner.calculateCancellationFee({ bookingId: 7 });
    const confirm = () =>
      owner.cancelWithoutRefund({
        bookingId: 7,
        quoteHash: quote.quoteHash,
        confirmNoRefund: true,
        reason: "requested_by_customer",
      });
    setAirline("suspended");
    await expect(confirm()).rejects.toMatchObject(SUSPENDED);
    expectNothingMoved();
    setAirline("active");
    const receipt = await confirm();
    expect(booking().status).toBe("cancelled");
    setAirline("suspended");
    await expect(owner.cancellationReceipt({ bookingId: 7 })).resolves.toEqual(
      receipt
    );
  });

  it("refuses split cancel and resume to the owner while suspended; admin and worker continue", async () => {
    seedSplit();
    const owner = callerFor(personalOwner);
    const quote = (await owner.splitCancellation({ bookingId: 7 })).quote!;
    const cancel = () =>
      owner.cancelSplitBooking({ bookingId: 7, quoteHash: quote.quoteHash });
    setAirline("suspended");
    await expect(cancel()).rejects.toMatchObject(SUSPENDED);
    expect(fixture.rows("booking_refund_plans")).toHaveLength(0);
    expect(booking().status).toBe("confirmed");
    setAirline("active");
    await cancel();
    // Reserved before the suspension: the shares are in flight.
    setAirline("suspended");
    await expect(
      owner.resumeSplitCancellation({ bookingId: 7, splitId: 1 })
    ).rejects.toMatchObject(SUSPENDED);
    expect(boundary.create).not.toHaveBeenCalled();
    await callerFor({
      id: 2,
      role: "admin",
      tenantId: null,
    }).resumeSplitCancellation({ bookingId: 7, splitId: 1 });
    expect(boundary.create).toHaveBeenCalledTimes(1);
    // The worker completes the other share reserved before the suspension.
    await processPendingSplitRefunds();
    expect(
      boundary.create.mock.calls
        .map(([request]) => request.payment_intent)
        .sort()
    ).toEqual(["pi_1", "pi_2"]);
  });

  it("refuses a tenanted owner on their own suspended airline", async () => {
    seedOrdinary();
    setAirline("suspended");
    await expect(
      createRefund(
        { bookingId: 7, userId: 9 },
        { id: 9, role: "user", tenantId: AIRLINE }
      )
    ).rejects.toMatchObject(SUSPENDED);
    expectNothingMoved();
  });

  it("keeps the platform administrator's refund on a suspended airline", async () => {
    seedOrdinary();
    setAirline("suspended");
    const admin = callerFor({ id: 2, role: "admin", tenantId: null });
    await expect(admin.checkRefundable({ bookingId: 7 })).resolves.toEqual({
      refundable: true,
    });
    await expect(
      admin.adminCreate({ bookingId: 7, userId: 9 })
    ).resolves.toMatchObject({ amount: 5000, status: "pending" });
    expect(boundary.create.mock.calls[0][0]).toMatchObject({
      payment_intent: "pi_original",
      amount: 5000,
    });
    expect(fixture.rows("ordinary_booking_refunds")[0]).toMatchObject({
      actorId: 2,
    });
  });

  it.each([
    ["single-intent", {}],
    [
      "multi-intent",
      {
        payment_receipts: [
          {
            paymentIntentId: "pi_original",
            bookingId: 7,
            targetId: 7,
            userId: 9,
            kind: "booking",
            amount: 10000,
            refundedAmount: 0,
            currency: "SAR",
            settlementStatus: "applied",
          },
          {
            paymentIntentId: "pi_upgrade",
            bookingId: 7,
            targetId: 1,
            userId: 9,
            kind: "modification",
            amount: 2000,
            refundedAmount: 0,
            currency: "SAR",
            settlementStatus: "applied",
            createdAt: new Date("2030-11-01T12:00:00Z"),
          },
        ],
      },
    ],
  ] as const)(
    "refuses a %s cancellation under the booking lock when the suspension lands after the preflight",
    async (kind, extra) => {
      seedOrdinary({}, extra as Record<string, any[]>);
      boundary.beforeList = () => setAirline("suspended");
      const owner = callerFor(personalOwner);
      await expect(owner.create({ bookingId: 7 })).rejects.toMatchObject(
        SUSPENDED
      );
      expect(boundary.create).not.toHaveBeenCalled();
      expect(fixture.rows("ordinary_booking_refunds")).toHaveLength(0);
      expect(fixture.rows("ordinary_booking_refund_parts")).toHaveLength(0);
      // The same command reserves once the airline is operational.
      boundary.beforeList = () => undefined;
      setAirline("active");
      await owner.create({ bookingId: 7 });
      expect(fixture.rows("ordinary_booking_refunds")).toHaveLength(1);
      expect(fixture.rows("ordinary_booking_refund_parts")).toHaveLength(
        kind === "multi-intent" ? 2 : 0
      );
      expect(boundary.create).toHaveBeenCalled();
    }
  );

  it("lets settlement complete a refund already at the provider while the owner cannot push it", async () => {
    seedOrdinary();
    const owner = callerFor(personalOwner);
    const quote = await owner.calculateCancellationFee({ bookingId: 7 });
    await owner.create({ bookingId: 7, quoteHash: quote.quoteHash });
    setAirline("suspended");
    await expect(
      owner.create({ bookingId: 7, quoteHash: quote.quoteHash })
    ).rejects.toMatchObject(SUSPENDED);
    expect(boundary.create).toHaveBeenCalledTimes(1);
    const [refund] = boundary.refunds;
    refund.status = "succeeded";
    await event("evt_suspended_refund", "refund.updated", refund);
    await event("evt_suspended_charge", "charge.refunded", {
      id: "ch_pi_original",
      payment_intent: "pi_original",
      amount: 10000,
      amount_refunded: quote.refundAmount,
      currency: "sar",
    });
    expect(booking().status).toBe("cancelled");
    expect(fixture.rows("payment_receipts")[0].refundedAmount).toBe(
      quote.refundAmount
    );
  });
});

// Review N1 and the review flag (owner decision "Fix both"): an owner's resume
// of a saved cancellation re-checks the airline under the booking lock, and
// waits for an admin while the command is flagged for review, as the worker
// does. Admin, worker and webhook paths are unchanged.
describe("resuming a saved cancellation", () => {
  const SUSPENDED = {
    code: "FORBIDDEN",
    message: "Airline tenant is not active",
  };
  const AWAITING_REVIEW = {
    code: "PRECONDITION_FAILED",
    message:
      "Cancellation refund is awaiting admin review; it cannot be resumed here",
  };
  const MULTI_INTENT = {
    payment_receipts: [
      {
        paymentIntentId: "pi_original",
        bookingId: 7,
        targetId: 7,
        userId: 9,
        kind: "booking",
        amount: 10000,
        refundedAmount: 0,
        currency: "SAR",
        settlementStatus: "applied",
      },
      {
        paymentIntentId: "pi_upgrade",
        bookingId: 7,
        targetId: 1,
        userId: 9,
        kind: "modification",
        amount: 2000,
        refundedAmount: 0,
        currency: "SAR",
        settlementStatus: "applied",
        createdAt: new Date("2030-11-01T12:00:00Z"),
      },
    ],
  };
  const KINDS = [
    ["single-intent", {}, 0],
    ["multi-intent", MULTI_INTENT, 2],
  ] as const;
  const airlineOwner: Actor = { id: 9, role: "user", tenantId: AIRLINE };
  const sent = () =>
    boundary.create.mock.calls.map(([request]) => [
      request.payment_intent,
      request.amount,
    ]);

  /** Accepted while the airline is operational; the first provider attempt
   * failed in transport, so the saved refund is still open. */
  async function acceptedThenTransportFailure(
    extra: Record<string, any[]>,
    parts: number
  ) {
    seedOrdinary({}, extra as Record<string, any[]>);
    boundary.fail = true;
    await expect(
      callerFor(personalOwner).create({ bookingId: 7 })
    ).rejects.toBeTruthy();
    boundary.fail = false;
    expect(boundary.refunds).toHaveLength(0);
    expect(fixture.rows("ordinary_booking_refund_parts")).toHaveLength(parts);
    boundary.create.mockClear();
  }
  const suspendAfterNextCheck = () => {
    boundary.afterTenantCheck = () => {
      boundary.afterTenantCheck = () => undefined;
      fixture.rows("tenants")[0].status = "suspended";
    };
  };
  function flagForReview() {
    for (const row of [
      fixture.rows("ordinary_booking_refunds")[0],
      ...fixture.rows("ordinary_booking_refund_parts").slice(0, 1),
    ])
      Object.assign(row, {
        status: "review_required",
        errorCode: "unknown_provider_outcome",
      });
  }

  it.each(KINDS)(
    "refuses the owner's %s resume when the suspension lands right after the preflight",
    async (_kind, extra, parts) => {
      await acceptedThenTransportFailure(extra, parts);
      suspendAfterNextCheck();
      await expect(
        callerFor(personalOwner).create({ bookingId: 7 })
      ).rejects.toMatchObject(SUSPENDED);
      expect(fixture.rows("tenants")[0].status).toBe("suspended");
      expect(boundary.create).not.toHaveBeenCalled();
      expect(fixture.rows("ordinary_booking_refunds")[0].status).toBe(
        "requesting"
      );
    }
  );

  it("keeps the worker sending parts reserved before the suspension (owner decision)", async () => {
    await acceptedThenTransportFailure(MULTI_INTENT, 2);
    fixture.rows("tenants")[0].status = "suspended";
    vi.advanceTimersByTime(61_000);
    await processPendingOrdinaryRefunds();
    expect(sent()).toEqual([
      ["pi_upgrade", 2000],
      ["pi_original", 3000],
    ]);
  });

  it.each(
    KINDS.flatMap(([kind, extra, parts]) =>
      [
        ["personal", personalOwner],
        ["airline", airlineOwner],
      ].map(([who, actor]) => [kind, who, actor, extra, parts] as const)
    )
  )(
    "refuses the %s resume of a review-flagged refund to the %s owner; an admin can push it",
    async (_kind, _who, actor, extra, parts) => {
      await acceptedThenTransportFailure(extra, parts);
      flagForReview();
      await expect(
        callerFor(actor as Actor).create({ bookingId: 7 })
      ).rejects.toMatchObject(AWAITING_REVIEW);
      expect(boundary.create).not.toHaveBeenCalled();
      expect(fixture.rows("ordinary_booking_refunds")[0]).toMatchObject({
        status: "review_required",
        errorCode: "unknown_provider_outcome",
      });
      // The worker leaves it too; only an admin pushes it.
      vi.advanceTimersByTime(61_000);
      await processPendingOrdinaryRefunds();
      expect(boundary.create).not.toHaveBeenCalled();
      await callerFor({ id: 2, role: "admin", tenantId: null }).adminCreate({
        bookingId: 7,
        userId: 9,
      });
      expect(sent()).toEqual(
        parts
          ? [
              ["pi_upgrade", 2000],
              ["pi_original", 3000],
            ]
          : [["pi_original", 5000]]
      );
    }
  );

  // Either half of the review condition refuses on its own.
  it.each(
    KINDS.flatMap(([kind, extra, parts]) =>
      [
        [
          "status only",
          { status: "review_required", errorCode: "provider_refund_conflict" },
        ],
        [
          "unknown outcome only",
          { status: "requesting", errorCode: "unknown_provider_outcome" },
        ],
      ].map(([half, flag]) => [kind, half, flag, extra, parts] as const)
    )
  )(
    "refuses the owner's %s resume flagged by %s",
    async (_kind, _half, flag, extra, parts) => {
      await acceptedThenTransportFailure(extra, parts);
      Object.assign(fixture.rows("ordinary_booking_refunds")[0], flag);
      await expect(
        callerFor(personalOwner).create({ bookingId: 7 })
      ).rejects.toMatchObject(AWAITING_REVIEW);
      expect(boundary.create).not.toHaveBeenCalled();
      expect(fixture.rows("ordinary_booking_refunds")[0]).toMatchObject(flag);
    }
  );
});

// Lab receipt ais440-v1, case F2: a split share flagged for review, or with
// an unknown provider outcome, is resolved or pushed only by an admin. An
// owner's resume is refused before any provider call, for every share of
// that cancellation.
describe("resuming a review-flagged split share", () => {
  const AWAITING_REVIEW = {
    code: "PRECONDITION_FAILED",
    message:
      "Cancellation refund is awaiting admin review; it cannot be resumed here",
  };
  const airlineOwner: Actor = { id: 9, role: "user", tenantId: AIRLINE };
  const share = (splitId: number) =>
    fixture.rows("booking_refund_items").find(i => i.splitId === splitId)!;
  const FLAGS = [
    [
      "flagged",
      { status: "review_required", errorCode: "unknown_provider_outcome" },
    ],
    [
      "status only",
      { status: "review_required", errorCode: "provider_refund_conflict" },
    ],
    [
      "unknown outcome only",
      { status: "requesting", errorCode: "unknown_provider_outcome" },
    ],
  ] as const;

  async function reservedThenFlagged(
    flag: Record<string, string>,
    providerHoldsRefund: boolean
  ) {
    seedSplit();
    const owner = callerFor(personalOwner);
    const quote = (await owner.splitCancellation({ bookingId: 7 })).quote!;
    await owner.cancelSplitBooking({
      bookingId: 7,
      quoteHash: quote.quoteHash,
    });
    const item = share(1);
    Object.assign(item, { ...flag, requestedAt: new Date() });
    if (providerHoldsRefund)
      boundary.refunds.push({
        id: "re_flagged",
        object: "refund",
        status: "succeeded",
        amount: item.refundAmount,
        currency: "sar",
        payment_intent: item.paymentIntentId,
        charge: "ch_flagged",
        metadata: JSON.parse(item.requestPayload).metadata,
        created: Math.floor(Date.now() / 1000),
      });
    boundary.listed = [];
    return structuredClone(item);
  }

  it.each(
    FLAGS.flatMap(([name, flag]) =>
      [
        ["personal", personalOwner],
        ["airline", airlineOwner],
      ].flatMap(([who, actor]) =>
        [true, false].map(held => [name, who, held, flag, actor] as const)
      )
    )
  )(
    "refuses the %s share to the %s owner (provider holds a refund: %s) with no provider call",
    async (_name, _who, held, flag, actor) => {
      const before = await reservedThenFlagged(flag, held);
      const owner = callerFor(actor as Actor);
      for (const splitId of [1, 2])
        await expect(
          owner.resumeSplitCancellation({ bookingId: 7, splitId })
        ).rejects.toMatchObject(AWAITING_REVIEW);
      expect(boundary.listed).toEqual([]);
      expect(boundary.create).not.toHaveBeenCalled();
      expect(share(1)).toEqual(before);
    }
  );

  it("lets an admin resolve the flagged share from the provider's refund", async () => {
    await reservedThenFlagged(FLAGS[0][1], true);
    await callerFor({
      id: 2,
      role: "admin",
      tenantId: null,
    }).resumeSplitCancellation({ bookingId: 7, splitId: 1 });
    expect(boundary.listed).toEqual(["pi_1"]);
    expect(boundary.create).not.toHaveBeenCalled();
    expect(share(1)).toMatchObject({
      status: "succeeded",
      refundId: "re_flagged",
    });
  });
});
