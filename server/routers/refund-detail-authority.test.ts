import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { bookings, paymentReceipts } from "../../drizzle/schema";
import type { TrpcContext } from "../_core/context";
import { authorityRelationalFixture } from "../__tests__/helpers/authority-relational-fixture";
import { refundsRouter } from "./refunds";

const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("../db", () => ({ getDb: async () => state.db }));
vi.mock("../stripe", async importOriginal => ({
  ...(await importOriginal<typeof import("../stripe")>()),
  stripe: {
    refunds: {
      retrieve: async (refundId: string) => ({
        id: refundId,
        amount: 5000,
        status: "succeeded",
        reason: "requested_by_customer",
        created: 1,
        payment_intent: refundId.replace(/^re_/, "pi_"),
      }),
    },
  },
}));

/** Source without comments, so a pinned call kept only in a comment fails. */
function code(path: string) {
  return readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
}

describe("refund detail authority boundary", () => {
  it("passes the authenticated actor and request tenant into refund detail lookup", () => {
    const source = code("server/routers/refunds.ts");

    expect(source).toContain("getDetails: protectedProcedure");
    expect(source).toContain("async ({ input, ctx })");
    expect(source).toMatch(
      /getRefundDetails\(input\.refundId, \{\s*\.\.\.ctx\.user,\s*tenantId: ctx\.tenantId,?\s*\}\)/
    );
    expect(source).toContain("z.string().min(1)");
  });

  it("binds non-admin refund reads to payment intent and the purchaser scope", () => {
    const source = code("server/services/refunds.service.ts");

    expect(source).toMatch(
      /getRefundDetails\(\s*refundId: string,\s*actor: RefundActor & \{ tenantId: number \| null \}\s*\)/
    );
    expect(source).toContain('import { isAdmin } from "./rbac.service"');
    expect(source).toContain("if (!isAdmin(actor.role))");
    expect(source).toContain("refund.payment_intent");
    expect(source).toContain("bookings.stripePaymentIntentId");
    // The booking owner column is inside purchaserBookingCondition (below);
    // the receipt owner is bound directly.
    expect(source).toContain("eq(paymentReceipts.userId, actor.id)");
    expect(source).toContain("actor.id");
    expect(source).toContain(
      "purchaserBookingCondition(actor.id, actor.tenantId)"
    );
    expect(source).toContain('code: "NOT_FOUND"');
  });

  it("keeps unauthorized refund reads behind a not-found boundary", () => {
    const source = code("server/services/refunds.service.ts");

    expect(source).toContain("if (!ownedBooking)");
    expect(source).toContain('message: "Refund not found"');
  });
});

// Through the router: purchaser 9 was moved from airline 3 to airline 4,
// account 11 is a personal account with no airline, and account 13 belongs to
// airline 7 but owns a booking with no airline.
describe("refund detail request tenant", () => {
  let fixture: ReturnType<typeof authorityRelationalFixture>;

  function callerFor(user: {
    id: number;
    role: string;
    tenantId: number | null;
  }) {
    return refundsRouter.createCaller({
      user: user as NonNullable<TrpcContext["user"]>,
      authMethod: "cookie",
      tenantId: user.tenantId,
      req: { headers: {}, ip: "127.0.0.1" } as TrpcContext["req"],
      res: {} as TrpcContext["res"],
    });
  }

  beforeEach(() => {
    fixture = authorityRelationalFixture([bookings, paymentReceipts]);
    state.db = fixture.db;
    for (const [id, userId, tenantId, intent] of [
      [71, 9, 3, "pi_moved_old"],
      [72, 9, 4, "pi_moved_new"],
      [74, 11, 3, "pi_personal_a"],
      [76, 13, null, "pi_airline_owner_null"],
    ] as const) {
      fixture.insert(bookings, {
        id,
        userId,
        tenantId,
        stripePaymentIntentId: intent,
      });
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

  afterEach(() => {
    state.db = null;
    fixture.close();
  });

  it("refuses the former airline's refund to a moved purchaser and serves the current one", async () => {
    const moved = callerFor({ id: 9, role: "user", tenantId: 4 });
    await expect(
      moved.getDetails({ refundId: "re_moved_old" })
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      moved.getDetails({ refundId: "re_moved_new" })
    ).resolves.toMatchObject({ id: "re_moved_new", amount: 5000 });
  });

  it("refuses an airline user's refund on their own booking with no airline", async () => {
    await expect(
      callerFor({ id: 13, role: "user", tenantId: 7 }).getDetails({
        refundId: "re_airline_owner_null",
      })
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("keeps a personal account's own refund on an airline readable", async () => {
    await expect(
      callerFor({ id: 11, role: "user", tenantId: null }).getDetails({
        refundId: "re_personal_a",
      })
    ).resolves.toMatchObject({ id: "re_personal_a", status: "succeeded" });
  });

  it("keeps the platform administrator's cross-airline read", async () => {
    await expect(
      callerFor({ id: 2, role: "admin", tenantId: null }).getDetails({
        refundId: "re_moved_old",
      })
    ).resolves.toMatchObject({ id: "re_moved_old" });
    expect(fixture.queries).toEqual([]);
  });
});
