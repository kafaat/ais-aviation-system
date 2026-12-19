import { TRPCError } from "@trpc/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bookings, paymentReceipts } from "../../drizzle/schema";
import { authorityRelationalFixture } from "../__tests__/helpers/authority-relational-fixture";
import {
  createRefund,
  getRefundDetails,
  isBookingRefundable,
  type RefundActor,
} from "./refunds.service";

const mocks = vi.hoisted(() => ({
  getDb: vi.fn(),
  limit: vi.fn(),
  update: vi.fn(),
  refund: vi.fn(),
  retrieveRefund: vi.fn(),
  listRefunds: vi.fn(),
  calculateFee: vi.fn(),
  reserve: vi.fn(),
  process: vi.fn(),
  request: null as any,
  departureTime: new Date("2030-01-01"),
  assertUnused: vi.fn(),
  refundsState: [] as Array<{
    id: string;
    amount: number;
    status: string;
    metadata: Record<string, string>;
  }>,
}));

vi.mock("./ticket-coupons.service", () => ({
  assertNoFlownCouponForCancellation: mocks.assertUnused,
}));
vi.mock("./booking-settlement.service", () => ({
  assertBookingDepartureReleasable: vi.fn(),
}));
// These tests isolate authorization, quoting and provider-command selection.
// ordinary-refund-boundary.test.ts exercises the real durable processor and
// transactional cancellation effects.
vi.mock("./ordinary-refund.service", () => ({
  getOrdinaryRefundCancellation: vi.fn(async () => undefined),
  reserveOrdinaryRefundCancellation: mocks.reserve,
  processOrdinaryRefundCancellation: mocks.process,
}));
vi.mock("../db", () => ({ getDb: mocks.getDb }));
vi.mock("../stripe", () => ({
  stripe: {
    charges: {
      retrieve: async () => ({
        id: "ch_test",
        amount: 10000,
        currency: "sar",
        amount_refunded: mocks.refundsState.reduce(
          (sum, refund) => sum + refund.amount,
          0
        ),
      }),
    },
    refunds: {
      create: mocks.refund,
      list: mocks.listRefunds,
      retrieve: mocks.retrieveRefund,
    },
  },
}));
vi.mock("./email.service", () => ({ sendRefundConfirmation: vi.fn() }));
vi.mock("./cancellation-fees.service", () => ({
  calculateCancellationFee: mocks.calculateFee,
}));
vi.mock("./cancellation-policy.service", () => ({
  quoteCancellationPolicy: (
    _tx: unknown,
    current: { totalAmount: number }
  ) => ({
    ...mocks.calculateFee(current.totalAmount, mocks.departureTime),
    quoteHash: "a".repeat(64),
    policyReason: "time_based",
    requiresZeroRefundConfirmation: false,
  }),
}));
vi.mock("./metrics.service", () => ({ trackRefundIssued: vi.fn() }));
vi.mock("./notification.service", () => ({ notifyRefundProcessed: vi.fn() }));

const owner = { id: 1, role: "user" };
const admin = { id: 2, role: "admin" };
const superAdmin = { id: 2, role: "super_admin" };
const input = { bookingId: 10, userId: 1 };
const booking = {
  id: 10,
  userId: 1,
  flightId: 20,
  totalAmount: 10000,
  paymentStatus: "paid",
  status: "confirmed",
  stripePaymentIntentId: "pi_test",
  cabinClass: "economy",
  numberOfPassengers: 1,
  bookingReference: "TEST01",
};

function refundRecord(
  id: string,
  amount: number,
  metadata: Record<string, string> = {}
) {
  return {
    id,
    amount,
    status: "succeeded",
    charge: "ch_test",
    metadata,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.refundsState.length = 0;
  mocks.request = null;
  mocks.departureTime = new Date("2030-01-01");
  mocks.reserve.mockImplementation(async (_database, input) => {
    mocks.request = input.request;
  });
  mocks.process.mockImplementation(
    async (_bookingId, observed) =>
      observed ??
      mocks.refund(mocks.request, {
        idempotencyKey: mocks.request.metadata.refundOperationId,
      })
  );

  const query = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    innerJoin: vi.fn().mockReturnThis(),
    for: vi.fn().mockReturnThis(),
    limit: mocks.limit,
  };
  mocks.limit
    .mockResolvedValueOnce([booking])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ departureTime: new Date("2030-01-01") }])
    .mockResolvedValueOnce([]) // No pending order-service refund liability.
    .mockResolvedValueOnce([{ paymentIntentId: "pi_test" }]) // Collection receipt.
    .mockResolvedValueOnce([booking]) // Locked re-read after settlement.
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([]);
  mocks.update.mockReturnValue({
    set: () => ({ where: vi.fn().mockResolvedValue([{ affectedRows: 1 }]) }),
  });
  const database = {
    select: () => query,
    update: mocks.update,
    transaction: vi.fn(),
  };
  database.transaction.mockImplementation(
    async (callback: (tx: typeof database) => unknown) => callback(database)
  );
  mocks.getDb.mockResolvedValue(database);
  mocks.calculateFee.mockReturnValue({ refundAmount: 8000 });
  mocks.listRefunds.mockImplementation(() => ({
    async *[Symbol.asyncIterator]() {
      for (const refund of mocks.refundsState) {
        yield refund;
      }
    },
  }));
  mocks.refund.mockImplementation(
    async ({
      amount,
      metadata,
    }: {
      amount: number;
      metadata: Record<string, string>;
    }) => {
      const refund = refundRecord("re_test", amount, metadata);
      mocks.refundsState.push(refund);
      return refund;
    }
  );
});

it("does not send a new cancellation refund to the provider for used carriage", async () => {
  mocks.assertUnused.mockRejectedValueOnce(
    new TRPCError({ code: "PRECONDITION_FAILED", message: "flown coupon" })
  );
  await expect(createRefund(input, owner)).rejects.toMatchObject({
    code: "PRECONDITION_FAILED",
    message: "flown coupon",
  });
  expect(mocks.assertUnused).toHaveBeenCalled();
  expectNoFinancialWrites();
});
it("exposes the used-carriage refusal to the cancellation form before quoting a provider refund", async () => {
  mocks.assertUnused.mockRejectedValueOnce(
    new TRPCError({ code: "PRECONDITION_FAILED", message: "flown coupon" })
  );
  expect(await isBookingRefundable(booking.id)).toEqual({
    refundable: false,
    reason: "flown coupon",
  });
  expect(mocks.listRefunds).not.toHaveBeenCalled();
});
function expectNoFinancialWrites() {
  expect(mocks.refund).not.toHaveBeenCalled();
  expect(mocks.update).not.toHaveBeenCalled();
  expect(mocks.reserve).not.toHaveBeenCalled();
  expect(mocks.process).not.toHaveBeenCalled();
}

describe("refund service authorization", () => {
  it.each([0, 1, 8000, 10000])(
    "rejects user amount override %s before any DB access",
    async amount => {
      await expect(
        createRefund({ ...input, amount }, owner)
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      expect(mocks.getDb).not.toHaveBeenCalled();
      expectNoFinancialWrites();
    }
  );

  it.each(["user", "finance", "airline_admin"])(
    "rejects a non-owner %s impersonating the declared booking owner",
    async role => {
      await expect(createRefund(input, { id: 99, role })).rejects.toMatchObject(
        { code: "NOT_FOUND" }
      );

      expect(mocks.getDb).not.toHaveBeenCalled();
      expectNoFinancialWrites();
    }
  );

  it("rejects a finance owner's privileged amount override", async () => {
    await expect(
      createRefund({ ...input, amount: 10000 }, { id: 1, role: "finance" })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(mocks.getDb).not.toHaveBeenCalled();
    expectNoFinancialWrites();
  });

  it("fails closed when a caller omits the trusted actor", async () => {
    await expect(
      createRefund(input, undefined as unknown as RefundActor)
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    expect(mocks.getDb).not.toHaveBeenCalled();
    expectNoFinancialWrites();
  });

  it.each([owner, admin, superAdmin])(
    "verifies the actual booking owner for actor %j",
    async actor => {
      mocks.limit.mockReset().mockResolvedValue([{ ...booking, userId: 99 }]);

      await expect(createRefund(input, actor)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });

      expectNoFinancialWrites();
    }
  );

  it.each(["admin", "super_admin"])(
    "allows platform administrator %s to inspect a refund across owners",
    async role => {
      mocks.retrieveRefund.mockResolvedValue({
        id: "re_other_owner",
        amount: 9000,
        status: "succeeded",
        reason: "requested_by_customer",
        created: 1,
        payment_intent: "pi_other_owner",
      });
      await expect(
        getRefundDetails("re_other_owner", { id: 2, role })
      ).resolves.toMatchObject({ id: "re_other_owner", amount: 9000 });
      expect(mocks.getDb).not.toHaveBeenCalled();
      expectNoFinancialWrites();
    }
  );

  it.each(["user", "finance", "airline_admin"])(
    "conceals another owner's refund from %s",
    async role => {
      mocks.retrieveRefund.mockResolvedValue({
        id: "re_other_owner",
        payment_intent: "pi_other_owner",
      });
      mocks.limit.mockReset().mockResolvedValue([]);
      await expect(
        getRefundDetails("re_other_owner", { id: 99, role })
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expectNoFinancialWrites();
    }
  );
});

// The refund detail read applies the purchaser scope of the other purchaser
// reads (purchaserBookingCondition). Purchaser 9 was moved from airline 3 to
// airline 4; account 11 is a personal account with no airline; account 13
// belongs to airline 7 but owns bookings with no airline. The predicates run
// on the relational fixture, so the stored tenant columns decide.
describe("refund detail purchaser scope", () => {
  let fixture: ReturnType<typeof authorityRelationalFixture>;
  const moved = { id: 9, role: "user", tenantId: 4 };
  const personal = { id: 11, role: "user", tenantId: null };

  beforeEach(() => {
    fixture = authorityRelationalFixture([bookings, paymentReceipts]);
    mocks.getDb.mockResolvedValue(fixture.db);
    mocks.retrieveRefund.mockImplementation(async (refundId: string) => ({
      id: refundId,
      amount: 5000,
      status: "succeeded",
      reason: "requested_by_customer",
      created: 1,
      payment_intent: refundId.replace(/^re_/, "pi_"),
    }));
    for (const [id, userId, tenantId, intent, receipt] of [
      [71, 9, 3, "pi_moved_old", true],
      [72, 9, 4, "pi_moved_new", true],
      [73, 9, 3, "pi_moved_legacy", false], // Legacy row: no receipt.
      [74, 11, 3, "pi_personal_a", true],
      [75, 11, 4, "pi_personal_b", true],
      [76, 13, null, "pi_airline_owner_null", true],
      [77, 13, null, "pi_airline_owner_legacy", false],
    ] as const) {
      fixture.insert(bookings, {
        id,
        userId,
        tenantId,
        stripePaymentIntentId: intent,
      });
      if (receipt)
        fixture.insert(paymentReceipts, {
          paymentIntentId: intent,
          kind: "booking",
          bookingId: id,
          userId,
          targetId: id,
          amount: 10000,
          currency: "SAR",
        });
    }
  });

  afterEach(() => fixture.close());

  it.each(["re_moved_old", "re_moved_legacy"])(
    "conceals %s on the former airline from a purchaser moved to another airline",
    async refundId => {
      await expect(getRefundDetails(refundId, moved)).rejects.toMatchObject({
        code: "NOT_FOUND",
        message: "Refund not found",
      });
      expectNoFinancialWrites();
    }
  );

  it.each(["re_airline_owner_null", "re_airline_owner_legacy"])(
    "conceals %s on a booking with no airline from its owner who has an airline",
    async refundId => {
      await expect(
        getRefundDetails(refundId, { id: 13, role: "user", tenantId: 7 })
      ).rejects.toMatchObject({
        code: "NOT_FOUND",
        message: "Refund not found",
      });
    }
  );

  it("serves the moved purchaser's own refund on their current airline", async () => {
    await expect(
      getRefundDetails("re_moved_new", moved)
    ).resolves.toMatchObject({ id: "re_moved_new", amount: 5000 });
  });

  it.each(["re_personal_a", "re_personal_b"])(
    "keeps a personal account's own refund %s readable on any airline",
    async refundId => {
      await expect(getRefundDetails(refundId, personal)).resolves.toMatchObject(
        { id: refundId, status: "succeeded" }
      );
    }
  );

  it.each([
    { refundId: "re_moved_old", actor: { id: 12, role: "user", tenantId: 3 } },
    { refundId: "re_moved_new", actor: { id: 12, role: "user", tenantId: 4 } },
    {
      refundId: "re_personal_a",
      actor: { id: 12, role: "user", tenantId: null },
    },
    {
      refundId: "re_moved_old",
      actor: { id: 12, role: "airline_admin", tenantId: 3 },
    },
    { refundId: "re_personal_b", actor: moved },
  ])(
    "conceals $refundId from another account $actor.role/$actor.tenantId",
    async ({ refundId, actor }) => {
      await expect(getRefundDetails(refundId, actor)).rejects.toMatchObject({
        code: "NOT_FOUND",
        message: "Refund not found",
      });
    }
  );

  it.each([
    { id: 2, role: "admin", tenantId: null },
    { id: 2, role: "super_admin", tenantId: 4 },
  ])(
    "keeps the platform $role cross-owner and cross-airline read",
    async actor => {
      await expect(
        getRefundDetails("re_moved_old", actor)
      ).resolves.toMatchObject({ id: "re_moved_old", amount: 5000 });
      expect(mocks.getDb).not.toHaveBeenCalled();
      expect(fixture.queries).toEqual([]);
    }
  );
});

describe("refund amount validation", () => {
  it("refuses to refund a split-funded invoice using the last payer's intent", async () => {
    mocks.limit
      .mockReset()
      .mockResolvedValueOnce([booking])
      .mockResolvedValueOnce([{ id: 4 }]);
    await expect(createRefund(input, owner)).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    expectNoFinancialWrites();
    expect(mocks.listRefunds).not.toHaveBeenCalled();
  });
  it("reports split funding as requiring per-payer refunds before calling Stripe", async () => {
    mocks.limit
      .mockReset()
      .mockResolvedValueOnce([booking])
      .mockResolvedValueOnce([{ id: 4 }]);
    expect(await isBookingRefundable(booking.id)).toMatchObject({
      refundable: false,
      reason: expect.stringContaining("each original payer"),
    });
    expect(mocks.listRefunds).not.toHaveBeenCalled();
  });
  it.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid admin override %s before DB access",
    async amount => {
      await expect(
        createRefund({ ...input, amount }, admin)
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });

      expect(mocks.getDb).not.toHaveBeenCalled();
      expectNoFinancialWrites();
    }
  );

  it("rejects an admin override above the booking total", async () => {
    await expect(
      createRefund({ ...input, amount: 10001 }, admin)
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    expectNoFinancialWrites();
  });

  it.each([0, -1, 1.5, 10001, NaN, Infinity])(
    "refuses a provider refund with calculated amount %s",
    async refundAmount => {
      mocks.calculateFee.mockReturnValue({ refundAmount });

      await expect(createRefund(input, owner)).rejects.toMatchObject({
        code: refundAmount === 0 ? "PRECONDITION_FAILED" : "BAD_REQUEST",
      });

      expectNoFinancialWrites();
    }
  );

  it("uses the cancellation policy for an ordinary user", async () => {
    const result = await createRefund(input, owner);

    expect(result.amount).toBe(8000);
    expect(result.cumulativeRefundedAmount).toBe(8000);
    expect(result.remainingRefundableAmount).toBe(2000);
    expect(mocks.refund).toHaveBeenCalledWith(
      {
        payment_intent: "pi_test",
        amount: 8000,
        reason: "requested_by_customer",
        metadata: {
          bookingId: "10",
          refundOperationId: "booking-10-cancel-pi_test",
        },
      },
      { idempotencyKey: "booking-10-cancel-pi_test" }
    );
  });

  it.each([admin, superAdmin])(
    "allows a valid override from the authenticated platform administrator %j",
    async actor => {
      const result = await createRefund({ ...input, amount: 10000 }, actor);

      expect(result.amount).toBe(10000);
      expect(result.cumulativeRefundedAmount).toBe(10000);
      expect(result.remainingRefundableAmount).toBe(0);
      expect(mocks.refund).toHaveBeenCalledWith(
        {
          payment_intent: "pi_test",
          amount: 10000,
          reason: "requested_by_customer",
          metadata: {
            bookingId: "10",
            refundOperationId: "booking-10-refund-10000",
          },
        },
        { idempotencyKey: "booking-10-refund-10000" }
      );
    }
  );

  it("rejects a refund that exceeds the provider-confirmed remaining balance", async () => {
    mocks.refundsState.push(refundRecord("re_prior", 3000));

    await expect(createRefund(input, owner)).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: expect.stringContaining("remaining refundable balance of 7000"),
    });

    expect(mocks.refund).not.toHaveBeenCalled();
  });

  it("uses cumulative provider refunds to detect a full refund", async () => {
    mocks.refundsState.push(refundRecord("re_prior", 2000));

    const result = await createRefund(input, owner);

    expect(result.amount).toBe(8000);
    expect(result.cumulativeRefundedAmount).toBe(10000);
    expect(result.remainingRefundableAmount).toBe(0);
  });

  it("reconciles a provider-success/local-timeout cancellation across midnight and a real fee-tier boundary", async () => {
    const { calculateCancellationFee } = await vi.importActual<
      typeof import("./cancellation-fees.service")
    >("./cancellation-fees.service");
    mocks.calculateFee.mockImplementation(calculateCancellationFee);
    vi.useFakeTimers({ toFake: ["Date"] });
    const flight = { departureTime: new Date("2030-01-02T21:00:00Z") };
    mocks.departureTime = flight.departureTime;
    try {
      vi.setSystemTime(new Date("2030-01-01T20:59:59Z"));
      mocks.limit.mockReset();
      for (let attempt = 0; attempt < 2; attempt++) {
        mocks.limit
          .mockResolvedValueOnce([booking])
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([flight])
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([{ paymentIntentId: "pi_test" }]);
      }
      mocks.limit.mockResolvedValueOnce([booking]).mockResolvedValue([]);
      mocks.refund.mockImplementationOnce(async params => {
        mocks.refundsState.push(
          refundRecord("re_first", params.amount, params.metadata)
        );
        throw new Error("Simulated lost provider response");
      });
      await expect(createRefund(input, owner)).rejects.toMatchObject({
        code: "INTERNAL_SERVER_ERROR",
      });
      vi.setSystemTime(new Date("2030-01-01T21:00:01Z"));
      expect(
        calculateCancellationFee(10000, flight.departureTime).refundAmount
      ).toBe(2500);
      const retry = await createRefund(input, owner);
      expect(retry).toMatchObject({ refundId: "re_first", amount: 5000 });
      expect(mocks.refund).toHaveBeenCalledTimes(1);
      expect(mocks.process).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
  it.each([2500, 0])(
    "recovers the original cancellation when the current policy refund falls to %s",
    async currentAmount => {
      mocks.refundsState.push(
        refundRecord("re_before_cutoff", 5000, {
          bookingId: "10",
          refundOperationId: "booking-10-cancel-pi_test",
        })
      );
      mocks.calculateFee.mockReturnValue({ refundAmount: currentAmount });
      const result = await createRefund(input, owner);
      expect(result).toMatchObject({
        refundId: "re_before_cutoff",
        amount: 5000,
      });
      expect(mocks.refund).not.toHaveBeenCalled();
    }
  );

  it("refuses to create a second refund after an ambiguous legacy amount crosses a policy threshold", async () => {
    mocks.refundsState.push(
      refundRecord("re_legacy", 5000, {
        bookingId: "10",
        refundOperationId: "booking-10-refund-5000",
      })
    );
    mocks.calculateFee.mockReturnValue({ refundAmount: 2500 });
    await expect(createRefund(input, owner)).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    expectNoFinancialWrites();
  });

  it("recovers the same provider operation without issuing money twice", async () => {
    mocks.refundsState.push(
      refundRecord("re_existing", 8000, {
        bookingId: "10",
        refundOperationId: "booking-10-refund-8000",
      })
    );

    const result = await createRefund(input, owner);

    expect(result.refundId).toBe("re_existing");
    expect(result.cumulativeRefundedAmount).toBe(8000);
    expect(mocks.refund).not.toHaveBeenCalled();
  });
});

describe("refund cancellation handoff", () => {
  it("passes the immutable cancellation purpose, amount and trusted actor to the durable processor", async () => {
    await createRefund({ ...input, reason: "plans changed" }, owner);
    expect(mocks.reserve).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        bookingId: 10,
        actor: owner,
        userId: owner.id,
        baseRefundedAmount: 0,
        request: expect.objectContaining({
          amount: 8000,
          payment_intent: "pi_test",
          metadata: {
            bookingId: "10",
            refundOperationId: "booking-10-cancel-pi_test",
          },
        }),
      })
    );
    expect(mocks.process).toHaveBeenCalledWith(10, undefined);
  });
  it("refuses to move money for a paid booking whose collection has no receipt", async () => {
    mocks.limit.mockReset();
    mocks.limit
      .mockResolvedValueOnce([booking])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ departureTime: new Date("2030-01-01") }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]); // No receipt for pi_test.
    await expect(createRefund(input, owner)).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    expectNoFinancialWrites();
    expect(mocks.process).not.toHaveBeenCalled();
  });
});
