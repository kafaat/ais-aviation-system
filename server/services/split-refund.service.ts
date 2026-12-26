import {
  recordReviewConflict,
  requireReview,
  updatePlanStatus,
} from "./split-refund-review.service";
import { assertNoFlownCouponForCancellation } from "./ticket-coupons.service";
import { assertNoOrderRefundPending } from "./order-refunds.service";
import {
  assertNoWithdrawnDispute,
  CHARGEBACK_PARTIAL_COVER,
  CHARGEBACK_SETTLED,
  DISPUTE_HOLD_ERROR,
  DISPUTE_HOLD_RETRY_MS,
  lostDisputeCover,
  lostDisputeIds,
  savedRefundDisputeGate,
} from "./payment-dispute.service";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, lte, desc, lt } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import type Stripe from "stripe";
import {
  bookings,
  bookingSegments,
  flights,
  paymentSplits,
  paymentReceipts,
  bookingRefundPlans,
  bookingRefundItems,
  bookingAncillaries,
  seatInventory,
} from "../../drizzle/schema";
import { getDb } from "../db";
import { stripe } from "../stripe";
import { quoteCancellationPolicy } from "./cancellation-policy.service";
import { assertZeroCancellationAllowed } from "./zero-refund-cancellation.service";
import { calculateRequestHash } from "./idempotency-v2.service";
import {
  cancelBookingResources,
  type SettlementTx,
} from "./booking-settlement.service";
import { settleVerifiedRefund } from "./payment-settlement.service";
import { recordEvent } from "./outbox.service";
import { isAdmin } from "./rbac.service";
import { purchaserBookingCondition } from "./access-control.service";
import { assertTenantOperational } from "./tenant.service";

type Actor = { id: number; role: string; tenantId?: number | null };
type Booking = typeof bookings.$inferSelect;
type Item = typeof bookingRefundItems.$inferSelect;
const options = { timeout: 15000, maxNetworkRetries: 0 };
const unavailable = (message: string) =>
  new TRPCError({ code: "PRECONDITION_FAILED", message });
const dbOrThrow = () => {
  const db = getDb();
  if (!db) throw new TRPCError({ code: "SERVICE_UNAVAILABLE" });
  return db;
};
/** Without an actor (worker, webhook) the booking is locked unscoped. A
 * non-admin actor uses the purchaser scope: a personal account (no tenant)
 * owns its booking on any airline; an airline user only within its tenant. */
async function lockBooking(tx: SettlementTx, bookingId: number, actor?: Actor) {
  const [booking] = await tx
    .select()
    .from(bookings)
    .where(
      and(
        eq(bookings.id, bookingId),
        actor && !isAdmin(actor.role)
          ? purchaserBookingCondition(actor.id, actor.tenantId)
          : undefined
      )
    )
    .for("update");
  if (!booking)
    throw new TRPCError({ code: "NOT_FOUND", message: "Booking not found" });
  return booking;
}
async function lockPlan(tx: SettlementTx, bookingId: number) {
  const [plan] = await tx
    .select()
    .from(bookingRefundPlans)
    .where(eq(bookingRefundPlans.bookingId, bookingId))
    .for("update");
  return plan;
}
async function lockItems(tx: SettlementTx, bookingId: number) {
  return await tx
    .select()
    .from(bookingRefundItems)
    .where(eq(bookingRefundItems.bookingId, bookingId))
    .orderBy(bookingRefundItems.splitId)
    .for("update");
}

/** Largest-remainder allocation uses integer arithmetic, conserves every halala
 * and breaks equal remainders by stable split ID, independent of query order. */
export function allocateSplitRefund(
  shares: { splitId: number; amount: number }[],
  refundAmount: number
) {
  const total = shares.reduce((n, s) => n + s.amount, 0);
  if (
    shares.length < 2 ||
    shares.length > 20 ||
    new Set(shares.map(s => s.splitId)).size !== shares.length ||
    shares.some(s => !Number.isSafeInteger(s.amount) || s.amount <= 0) ||
    !Number.isSafeInteger(total) ||
    !Number.isSafeInteger(refundAmount) ||
    refundAmount <= 0 ||
    refundAmount > total
  )
    throw unavailable("Invalid refund allocation");
  const portions = shares.map(s => {
    const product = BigInt(s.amount) * BigInt(refundAmount);
    return {
      ...s,
      refundAmount: Number(product / BigInt(total)),
      remainder: product % BigInt(total),
    };
  });
  let left = refundAmount - portions.reduce((n, s) => n + s.refundAmount, 0);
  portions.sort((a, b) =>
    a.remainder === b.remainder
      ? a.splitId - b.splitId
      : a.remainder > b.remainder
        ? -1
        : 1
  );
  for (const s of portions) if (left-- > 0) s.refundAmount++;
  return portions
    .sort((a, b) => a.splitId - b.splitId)
    .map(({ remainder: _remainder, ...s }) => s);
}

async function quoteFor(tx: SettlementTx, booking: Booking) {
  await assertNoFlownCouponForCancellation(tx, booking.id);
  await assertNoOrderRefundPending(tx, booking.id);
  if (
    booking.status !== "confirmed" ||
    booking.paymentStatus !== "paid" ||
    booking.checkedIn ||
    booking.deletedAt
  )
    throw unavailable(
      "Only confirmed, paid bookings before check-in can use split cancellation"
    );
  const shares = await tx
    .select()
    .from(paymentSplits)
    .where(eq(paymentSplits.bookingId, booking.id))
    .orderBy(paymentSplits.id)
    .for("update");
  const active = shares.filter(
    s => !["cancelled", "expired"].includes(s.status)
  );
  const receipts = await tx
    .select()
    .from(paymentReceipts)
    .where(eq(paymentReceipts.bookingId, booking.id))
    .for("update");
  const funding = receipts.filter(
    r => r.settlementStatus !== "review_refunded"
  );
  if (
    active.length < 2 ||
    active.length > 20 ||
    active.some(
      s =>
        s.status !== "paid" || !Number.isSafeInteger(s.amount) || s.amount < 100
    ) ||
    funding.length !== active.length ||
    funding.some(
      r =>
        r.kind !== "split_payment" ||
        r.settlementStatus !== "applied" ||
        r.refundedAmount !== 0
    ) ||
    active.some(
      s =>
        !funding.some(
          r =>
            r.paymentIntentId === s.stripePaymentIntentId &&
            r.targetId === s.id &&
            r.userId === booking.userId &&
            r.amount === s.amount &&
            r.currency.toLowerCase() === "sar"
        )
    ) ||
    active.reduce((n, s) => n + s.amount, 0) !== booking.totalAmount
  )
    throw unavailable(
      "Split funding must be fully reconciled and unrefunded before cancellation"
    );
  const segments = await tx
    .select()
    .from(bookingSegments)
    .where(eq(bookingSegments.bookingId, booking.id))
    .for("update");
  const flightIds = [
    ...new Set([booking.flightId, ...segments.map(s => s.flightId)]),
  ].sort((a, b) => a - b);
  const itinerary = await tx
    .select()
    .from(flights)
    .where(inArray(flights.id, flightIds))
    .orderBy(flights.id)
    .for("update");
  if (itinerary.length !== flightIds.length)
    throw unavailable("Itinerary is incomplete");
  const [checkedInPassenger] = await tx
    .select({ id: seatInventory.id })
    .from(seatInventory)
    .where(
      and(
        eq(seatInventory.bookingId, booking.id),
        eq(seatInventory.status, "checked_in")
      )
    )
    .limit(1)
    .for("update");
  if (checkedInPassenger)
    throw unavailable(
      "A passenger is checked in; airport offload is required before cancellation"
    );
  const departure = new Date(
    Math.min(...itinerary.map(f => f.departureTime.getTime()))
  );
  const fee = await quoteCancellationPolicy(tx, booking, itinerary);
  if (departure.getTime() <= Date.now())
    throw unavailable(
      "Self-service cancellation is unavailable after departure"
    );
  if (fee.refundAmount === 0) await assertZeroCancellationAllowed(tx, booking);
  // A split cancellation without refunds stays available; it voids the coupons.
  // A payer whose dispute was lost cannot be refunded again.
  else
    await assertNoWithdrawnDispute(
      tx,
      booking.id,
      active.flatMap(s =>
        s.stripePaymentIntentId ? [s.stripePaymentIntentId] : []
      )
    );
  const allocated =
    fee.refundAmount === 0
      ? active.map(s => ({ splitId: s.id, amount: s.amount, refundAmount: 0 }))
      : allocateSplitRefund(
          active.map(s => ({ splitId: s.id, amount: s.amount })),
          fee.refundAmount
        );
  const bySplitId = new Map(active.map(s => [s.id, s]));
  const items = allocated.map(a => {
    const s = bySplitId.get(a.splitId);
    if (!s)
      throw unavailable("Refund allocation refers to an inactive payer share");
    if (!s.stripePaymentIntentId)
      throw unavailable(
        `Payer share ${s.id} has no settled payment to refund against`
      );
    return {
      splitId: s.id,
      payerName: s.payerName,
      paidAmount: s.amount,
      refundAmount: a.refundAmount,
      paymentIntentId: s.stripePaymentIntentId,
    };
  });
  const quoteHash = calculateRequestHash({
    bookingId: booking.id,
    userId: booking.userId,
    tenantId: booking.tenantId,
    cabinClass: booking.cabinClass,
    numberOfPassengers: booking.numberOfPassengers,
    itinerary: itinerary.map(f => ({
      id: f.id,
      departureTime: f.departureTime,
    })),
    fee,
    items,
  });
  return { ...fee, quoteHash, items };
}

async function view(tx: SettlementTx, booking: Booking) {
  const plan = await lockPlan(tx, booking.id);
  if (plan) {
    const items = await lockItems(tx, booking.id);
    const shares = await tx
      .select()
      .from(paymentSplits)
      .where(eq(paymentSplits.bookingId, booking.id));
    // Review is an operational state, not evidence that a posted refund vanished.
    // Only the persisted owned receipt proves money settled locally; a provider
    // success held for finance before settlement still has refundedAmount zero.
    // Owner decision (20 Dec): report it only for a share reviewed after a
    // lost dispute, and only while the provider has not reported the refund
    // failed or canceled. Any other review, a provider reversal included,
    // reports zero as before: the customer must not see money they never got.
    const receipts = await tx
      .select()
      .from(paymentReceipts)
      .where(eq(paymentReceipts.bookingId, booking.id));
    return {
      splitFunded: true,
      quote: null,
      reason: null,
      plan: {
        id: plan.id,
        status: plan.status,
        totalAmount: plan.totalAmount,
        refundAmount: plan.refundAmount,
        cancellationFee: plan.cancellationFee,
        items: items.map(i => ({
          splitId: i.splitId,
          payerName:
            shares.find(s => s.id === i.splitId)?.payerName ??
            `Payer ${i.splitId}`,
          paidAmount: i.collectedAmount,
          refundAmount: i.refundAmount,
          status: i.status,
          refundedAmount:
            i.status === "succeeded"
              ? i.refundAmount
              : i.status === "review_required" &&
                  i.refundId &&
                  i.errorCode === REFUND_AFTER_LOST_DISPUTE &&
                  !["failed", "canceled"].includes(i.providerStatus ?? "")
                ? Math.min(
                    i.refundAmount,
                    receipts.find(
                      r =>
                        r.paymentIntentId === i.paymentIntentId &&
                        r.userId === booking.userId &&
                        r.kind === "split_payment" &&
                        r.targetId === i.splitId
                    )?.refundedAmount ?? 0
                  )
                : 0,
          refundId: i.refundId,
          providerStatus: i.providerStatus,
          errorCode: i.errorCode,
        })),
      },
    };
  }
  const shares = await tx
    .select()
    .from(paymentSplits)
    .where(eq(paymentSplits.bookingId, booking.id));
  if (!shares.some(s => s.stripePaymentIntentId))
    return { splitFunded: false, quote: null, plan: null, reason: null };
  try {
    const quote = await quoteFor(tx, booking);
    return {
      splitFunded: true,
      plan: null,
      reason: null,
      quote: {
        ...quote,
        items: quote.items.map(({ paymentIntentId: _id, ...i }) => i),
      },
    };
  } catch (error) {
    if (!(error instanceof TRPCError) || error.code !== "PRECONDITION_FAILED")
      throw error;
    return {
      splitFunded: true,
      quote: null,
      plan: null,
      reason: error.message,
    };
  }
}

/** Read/preview has no provider effects and never reserves a cancellation. */
export async function getSplitRefundCancellation(
  bookingId: number,
  actor: Actor
) {
  if (!actor) throw new TRPCError({ code: "UNAUTHORIZED" });
  return await dbOrThrow().transaction(async tx =>
    view(tx, await lockBooking(tx, bookingId, actor))
  );
}

/** Booking lock serializes double clicks and collection/refund races. The plan,
 * each original payer request, all itinerary releases and audit events commit together. */
export async function reserveSplitRefundCancellation(
  input: {
    bookingId: number;
    quoteHash: string;
    reason: "requested_by_customer" | "duplicate";
    notes?: string;
    confirmNoRefund?: boolean;
  },
  actor: Actor
) {
  if (!actor) throw new TRPCError({ code: "UNAUTHORIZED" });
  if (
    !/^[a-f0-9]{64}$/.test(input.quoteHash) ||
    !["requested_by_customer", "duplicate"].includes(input.reason) ||
    (input.notes?.length ?? 0) > 500
  )
    throw new TRPCError({ code: "BAD_REQUEST" });
  return await dbOrThrow().transaction(async tx => {
    const booking = await lockBooking(tx, input.bookingId, actor);
    // Self-service cancellation needs an operational airline (owner decision).
    if (!isAdmin(actor.role))
      await assertTenantOperational(tx, booking.tenantId);
    const previous = await lockPlan(tx, booking.id);
    if (previous) {
      if (previous.refundAmount === 0 && input.confirmNoRefund !== true)
        throw unavailable(
          "Confirm that no money will be refunded before cancelling"
        );
      if (previous.quoteHash !== input.quoteHash)
        throw unavailable(
          "Cancellation is already reserved; refresh its status"
        );
      return view(tx, booking);
    }
    const quote = await quoteFor(tx, booking);
    if (quote.quoteHash !== input.quoteHash)
      throw unavailable(
        "Cancellation quote changed; review the new amounts before confirming"
      );
    if (quote.refundAmount === 0 && input.confirmNoRefund !== true)
      throw unavailable(
        "Confirm that no money will be refunded before cancelling"
      );
    const planId = randomUUID();
    await tx.insert(bookingRefundPlans).values({
      bookingId: booking.id,
      id: planId,
      actorId: actor.id,
      quoteHash: quote.quoteHash,
      totalAmount: quote.totalAmount,
      refundAmount: quote.refundAmount,
      cancellationFee: quote.cancellationFee,
      policyTier:
        quote.policyReason === "nonrefundable_fare"
          ? "nonrefundable"
          : quote.tier,
      reason: input.reason,
      notes: input.notes ?? null,
      status: quote.refundAmount === 0 ? "completed" : "processing",
    });
    for (const allocation of quote.items) {
      const id = randomUUID();
      const request: Stripe.RefundCreateParams = {
        payment_intent: allocation.paymentIntentId,
        amount: allocation.refundAmount,
        reason: input.reason,
        metadata: {
          purpose: "split_cancellation",
          bookingId: String(booking.id),
          planId,
          refundRequestId: id,
          splitId: String(allocation.splitId),
        },
      };
      await tx.insert(bookingRefundItems).values({
        id,
        bookingId: booking.id,
        planId,
        splitId: allocation.splitId,
        paymentIntentId: allocation.paymentIntentId,
        collectedAmount: allocation.paidAmount,
        refundAmount: allocation.refundAmount,
        requestPayload: JSON.stringify(request),
        status: allocation.refundAmount === 0 ? "succeeded" : "queued",
        requestedAt: null,
        refundId: null,
        providerStatus: allocation.refundAmount === 0 ? "not_required" : null,
        errorCode: null,
        nextAttemptAt: new Date(),
      });
    }
    await cancelBookingResources(
      tx,
      booking,
      quote.refundAmount === 0
        ? "Customer confirmed split cancellation without refunds"
        : "Split cancellation with reserved payer refunds",
      actor.id
    );
    await tx
      .update(bookingAncillaries)
      .set({ status: "cancelled" })
      .where(
        and(
          eq(bookingAncillaries.bookingId, booking.id),
          eq(bookingAncillaries.status, "active")
        )
      );
    await recordEvent(tx, {
      aggregateType: "booking",
      aggregateId: booking.id,
      tenantId: booking.tenantId,
      eventType: "booking.split_refund_reserved",
      payload: {
        bookingId: booking.id,
        planId,
        actorId: actor.id,
        refundAmount: quote.refundAmount,
        cancellationFee: quote.cancellationFee,
        policyReason: quote.policyReason,
        ...(quote.refundAmount === 0
          ? { confirmNoRefund: true, providerRefundsRequired: false }
          : {}),
      },
    });
    return view(tx, booking);
  });
}

/** Owner decision ("surface it to finance"): a provider refund of a share
 * whose payer has lost a dispute on the same collection is reviewed by finance,
 * never settled as an ordinary refund; the customer may be repaid twice. */
export const REFUND_AFTER_LOST_DISPUTE = "refund_after_lost_dispute";
/** Applies that decision on every settlement path: the provider's response or
 * history (processItem) and its verified refund events. A refund that can
 * still pay the payer (not failed or canceled) of a share not yet settled is
 * kept on the share and sent to finance review when a dispute on the share's
 * collection is lost, also while another dispute still has funds withdrawn.
 * Returns whether it did. The caller holds the booking lock and has matched
 * the refund to the share. */
async function reviewRefundAfterLostDispute(
  tx: SettlementTx,
  booking: Booking,
  item: Item,
  refund: Stripe.Refund
) {
  const unsettled =
    ["queued", "requesting", "pending"].includes(item.status) ||
    (item.status === "review_required" &&
      item.errorCode === "unknown_provider_outcome");
  if (
    !unsettled ||
    refund.status === "failed" ||
    refund.status === "canceled" ||
    !(await lostDisputeIds(tx, booking.id, item.paymentIntentId)).length
  )
    return false;
  await tx
    .update(bookingRefundItems)
    .set({ refundId: refund.id, providerStatus: refund.status })
    .where(eq(bookingRefundItems.id, item.id));
  await requireReview(tx, booking, item, REFUND_AFTER_LOST_DISPUTE);
  return true;
}
/** Refresh verified evidence without resolving finance's decision or posting money.
 * Delayed nonterminal events must not erase a terminal provider outcome. */
async function refreshFinanceEvidence(
  tx: SettlementTx,
  booking: Booking,
  item: Item,
  refund: Stripe.Refund
) {
  if (
    item.status !== "review_required" ||
    item.errorCode !== REFUND_AFTER_LOST_DISPUTE
  )
    return false;
  // Failed/canceled outcomes are final; an older success cannot revive them.
  if (["failed", "canceled"].includes(item.providerStatus ?? "")) return true;
  const terminal = ["succeeded", "failed", "canceled"];
  if (
    terminal.includes(item.providerStatus ?? "") &&
    !terminal.includes(refund.status ?? "")
  )
    return true;
  if (item.refundId === refund.id && item.providerStatus === refund.status)
    return true;
  await tx
    .update(bookingRefundItems)
    .set({ refundId: refund.id, providerStatus: refund.status })
    .where(eq(bookingRefundItems.id, item.id));
  await recordEvent(tx, {
    aggregateType: "booking",
    aggregateId: booking.id,
    tenantId: booking.tenantId,
    eventType: "booking.split_refund_item_updated",
    payload: {
      bookingId: booking.id,
      splitId: item.splitId,
      requestId: item.id,
      status: item.status,
      providerStatus: refund.status,
    },
  });
  return true;
}
/** A provider refund that does not match the share. A share under review after
 * a lost dispute keeps that code, so finance keeps the marker and the customer
 * keeps seeing the posted refund; the conflict is reported as its own event.
 * The status of the share's own refund still counts, even when its other
 * details no longer match: a failed refund must not be shown as refunded.
 * A history read passes the ids it met instead of one verified refund. */
async function reviewProviderConflict(
  tx: SettlementTx,
  booking: Booking,
  item: Item,
  refund: Stripe.Refund | null,
  listedIds: string[] = []
) {
  const code = "provider_refund_conflict";
  if (
    item.status !== "review_required" ||
    item.errorCode !== REFUND_AFTER_LOST_DISPUTE
  )
    return requireReview(tx, booking, item, code);
  if (refund && isRecordedRefund(item, refund))
    await refreshFinanceEvidence(tx, booking, item, refund);
  const ids = refund
    ? [refund.id]
    : listedIds.filter(id => id !== item.refundId);
  for (const id of ids.length ? ids : [null])
    await recordReviewConflict(tx, booking, item, code, id);
}
const reference = (value: string | { id: string } | null) =>
  typeof value === "string" ? value : value?.id;
function isRecordedRefund(item: Item, refund: Stripe.Refund) {
  return (
    Boolean(item.refundId) &&
    item.refundId === refund.id &&
    reference(refund.payment_intent) === item.paymentIntentId
  );
}
function requestForItem(item: Item): Stripe.RefundCreateParams {
  const request = JSON.parse(item.requestPayload) as Stripe.RefundCreateParams;
  const metadata = {
    purpose: "split_cancellation",
    bookingId: String(item.bookingId),
    planId: item.planId,
    refundRequestId: item.id,
    splitId: String(item.splitId),
  };
  if (
    request.payment_intent !== item.paymentIntentId ||
    request.amount !== item.refundAmount ||
    !Number.isSafeInteger(item.refundAmount) ||
    item.refundAmount <= 0 ||
    item.refundAmount > item.collectedAmount ||
    !["requested_by_customer", "duplicate"].includes(request.reason ?? "") ||
    Object.keys(request).sort().join(",") !==
      "amount,metadata,payment_intent,reason" ||
    calculateRequestHash(request.metadata) !== calculateRequestHash(metadata)
  )
    throw unavailable("Invalid frozen refund request");
  return request;
}
function hasKnownFinanceRefund(item: Item) {
  return (
    item.status === "review_required" &&
    item.errorCode === REFUND_AFTER_LOST_DISPUTE &&
    Boolean(item.refundId)
  );
}

function matches(
  item: Item,
  refund: Stripe.Refund,
  request: Stripe.RefundCreateParams
) {
  return (
    refund.id &&
    (!item.refundId || item.refundId === refund.id) &&
    reference(refund.payment_intent) === item.paymentIntentId &&
    reference(refund.charge) &&
    refund.amount === item.refundAmount &&
    refund.currency.toLowerCase() === "sar" &&
    Object.entries(request.metadata ?? {}).every(
      ([k, v]) => refund.metadata?.[k] === v
    )
  );
}

/** A corrupt request cannot authorize payment or a positive financial update.
 * A verified reversal of the already recorded provider identity can only
 * clear the displayed refund; it leaves the finance marker and ledger intact. */
async function matchesOrReview(
  tx: SettlementTx,
  booking: Booking,
  item: Item,
  refund: Stripe.Refund
) {
  let request: Stripe.RefundCreateParams;
  try {
    request = requestForItem(item);
  } catch (error) {
    if (!hasKnownFinanceRefund(item)) throw error;
    await recordReviewConflict(
      tx,
      booking,
      item,
      "invalid_refund_request",
      null
    );
    if (isRecordedRefund(item, refund)) {
      if (refund.status === "failed" || refund.status === "canceled")
        await refreshFinanceEvidence(tx, booking, item, refund);
    } else {
      await recordReviewConflict(
        tx,
        booking,
        item,
        "provider_refund_conflict",
        refund.id
      );
    }
    return false;
  }
  if (matches(item, refund, request)) return true;
  await reviewProviderConflict(tx, booking, item, refund);
  return false;
}

/** Accept only a signature-verified webhook or an authenticated Stripe response.
 * A charge aggregate alone cannot prove an individual refund succeeded. */
export async function recordVerifiedSplitRefund(
  tx: SettlementTx,
  refund: Stripe.Refund,
  eventId: string
) {
  const paymentIntentId = reference(refund.payment_intent);
  if (!paymentIntentId) return false;
  const [hint] = await tx
    .select()
    .from(bookingRefundItems)
    .where(eq(bookingRefundItems.paymentIntentId, paymentIntentId))
    .limit(1);
  if (!hint) return false;
  // Zero allocations are local cancellation decisions. They cannot identify a
  // later provider refund, which must retain its own financial evidence.
  if (hint.refundAmount === 0 && hint.providerStatus === "not_required")
    return false;
  const booking = await lockBooking(tx, hint.bookingId);
  await lockPlan(tx, booking.id);
  const item = (await lockItems(tx, booking.id)).find(i => i.id === hint.id);
  if (!item)
    throw new Error(
      `Refund item ${hint.id} vanished from booking ${booking.id} while settling`
    );
  if (!(await matchesOrReview(tx, booking, item, refund))) return true;
  if (await refreshFinanceEvidence(tx, booking, item, refund)) return true;
  const failed = refund.status === "failed" || refund.status === "canceled";
  // Terminal failure/review cannot be undone by an older success or pending event.
  if (["failed", "review_required"].includes(item.status)) return true;
  if (item.status === "succeeded") {
    if (failed || refund.status === "requires_action")
      await requireReview(tx, booking, item, "provider_reversed_refund");
    return true;
  }
  // A refund that can still pay out, reported after the payer's lost dispute,
  // is never recorded as an ordinary refund (see reviewRefundAfterLostDispute).
  if (await reviewRefundAfterLostDispute(tx, booking, item, refund))
    return true;
  const status = failed
    ? "failed"
    : refund.status === "succeeded"
      ? "succeeded"
      : "pending";
  await tx
    .update(bookingRefundItems)
    .set({
      refundId: refund.id,
      status,
      providerStatus: refund.status,
      errorCode: failed
        ? "provider_refund_failed"
        : refund.status === "requires_action"
          ? "provider_action_required"
          : null,
      nextAttemptAt: new Date(Date.now() + 5 * 60_000),
    })
    .where(eq(bookingRefundItems.id, item.id));
  if (status === "succeeded") {
    // Reservation admitted exactly one untouched receipt per payer. This verified
    // individual refund is that receipt's confirmed cumulative refund; aggregate
    // charge events are deferred for these planned references (see settlement).
    const chargeId = reference(refund.charge);
    if (!chargeId)
      throw new Error(
        `Provider reported refund ${refund.id} as succeeded without a charge`
      );
    await settleVerifiedRefund(tx, {
      paymentIntentId,
      chargeId,
      amount: item.collectedAmount,
      amountRefunded: item.refundAmount,
      currency: refund.currency,
      eventId,
      refundId: refund.id,
    });
  }
  if (item.status !== status || item.providerStatus !== refund.status)
    await recordEvent(tx, {
      aggregateType: "booking",
      aggregateId: booking.id,
      tenantId: booking.tenantId,
      eventType: "booking.split_refund_item_updated",
      payload: {
        bookingId: booking.id,
        splitId: item.splitId,
        requestId: item.id,
        status,
      },
    });
  await updatePlanStatus(tx, booking);
  return true;
}

/** A single durable provider command, shared by the authenticated UI and worker.
 * Transport retries always use the saved payload and key. A missing outcome older
 * than 23h is quarantined; listing may still recover it without issuing money. */
async function processItem(bookingId: number, splitId: number, actor?: Actor) {
  const db = dbOrThrow();
  // A share that may already have reached the provider is never reissued after
  // a lost dispute: it is looked up in provider history and reviewed, either
  // as unknown or, when a refund is found, by finance (see settlement below).
  let noNewRefund = false;
  const item = await db.transaction(async tx => {
    const booking = await lockBooking(tx, bookingId, actor);
    // An owner's resume needs an operational airline; the worker (no actor)
    // keeps completing shares reserved before a suspension.
    if (actor && !isAdmin(actor.role))
      await assertTenantOperational(tx, booking.tenantId);
    if (!(await lockPlan(tx, bookingId)))
      throw unavailable("Cancellation plan not found");
    const items = await lockItems(tx, bookingId);
    // Owner decision: resolving or pushing a share flagged for review, or
    // whose provider outcome is unknown, is the admin's action; an owner
    // waits, as the worker leaves it. Checked before any provider call.
    if (
      actor &&
      !isAdmin(actor.role) &&
      items.some(
        i =>
          i.status === "review_required" ||
          i.errorCode === "unknown_provider_outcome"
      )
    )
      throw unavailable(
        "Cancellation refund is awaiting admin review; it cannot be resumed here"
      );
    const item = items.find(i => i.splitId === splitId);
    if (!item)
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Refund share not found",
      });
    if (
      item.refundAmount === 0 &&
      item.providerStatus === "not_required" &&
      item.status === "succeeded"
    )
      return null;
    try {
      requestForItem(item);
    } catch {
      // Preserve the verified lost-dispute refund for finance while reporting
      // the corrupted request separately. Never issue or retrieve a refund
      // using an invalid frozen payload.
      if (hasKnownFinanceRefund(item))
        await recordReviewConflict(
          tx,
          booking,
          item,
          "invalid_refund_request",
          null
        );
      else await requireReview(tx, booking, item, "invalid_refund_request");
      return null;
    }
    if (
      item.status === "succeeded" ||
      item.status === "failed" ||
      (item.status === "review_required" &&
        item.errorCode !== "unknown_provider_outcome" &&
        !(
          actor &&
          isAdmin(actor.role) &&
          item.errorCode === REFUND_AFTER_LOST_DISPUTE &&
          item.refundId
        ))
    )
      return null;
    // A share reserved before a dispute withdrew the funds waits, queued and
    // retryable, while the dispute holds them. An existing provider refund
    // still reconciles, unless a dispute on its collection is lost (see
    // settlement below). After a lost dispute on this payer's collection the
    // bank has returned the money: a share it covers is closed with no
    // provider refund; the other payers' shares proceed.
    let gate = item.refundId
      ? null
      : await savedRefundDisputeGate(tx, bookingId, item.paymentIntentId);
    let cover: number | null = null;
    if (gate?.state === "lost" && !item.requestedAt) {
      cover = await lostDisputeCover(tx, bookingId, item.paymentIntentId, {
        source: "split",
        id: item.id,
      });
      // A lost close delivered before its withdrawal waits for the amount.
      if (cover === null) gate = { ...gate, state: "held" };
    }
    if (gate?.state === "held") {
      if (["queued", "requesting", "pending"].includes(item.status))
        await tx
          .update(bookingRefundItems)
          .set({
            errorCode: DISPUTE_HOLD_ERROR,
            nextAttemptAt: new Date(Date.now() + DISPUTE_HOLD_RETRY_MS),
          })
          .where(eq(bookingRefundItems.id, item.id));
      return null;
    }
    if (gate?.state === "lost") {
      if (item.requestedAt) noNewRefund = true;
      else if (cover !== null) {
        if (cover >= item.refundAmount) {
          await tx
            .update(bookingRefundItems)
            .set({ status: "succeeded", errorCode: CHARGEBACK_SETTLED })
            .where(eq(bookingRefundItems.id, item.id));
          await updatePlanStatus(tx, booking);
          return null;
        }
        // A share only partly covered keeps its planned amount; the plan's
        // payer allocation cannot carry a remainder, so it is reviewed.
        if (cover > 0) {
          await requireReview(tx, booking, item, CHARGEBACK_PARTIAL_COVER);
          return null;
        }
      }
    }
    const requestedAt = item.requestedAt ?? new Date();
    await tx
      .update(bookingRefundItems)
      .set({
        requestedAt,
        status: item.status === "queued" ? "requesting" : item.status,
        nextAttemptAt: new Date(Date.now() + 60_000),
      })
      .where(eq(bookingRefundItems.id, item.id));
    return { ...item, requestedAt };
  });
  if (!item) return;
  const lockCurrent = async (tx: SettlementTx) => {
    const current = (await lockItems(tx, bookingId)).find(
      i => i.id === item.id
    );
    if (!current)
      throw new Error(
        `Refund item ${item.id} vanished from booking ${bookingId} while reconciling`
      );
    return current;
  };
  try {
    let refund: Stripe.Refund | undefined;
    if (item.refundId) {
      refund = await stripe.refunds.retrieve(item.refundId, options);
    } else {
      let scanned = 0;
      let conflict = false;
      const conflictIds: string[] = [];
      for await (const existing of stripe.refunds.list(
        { payment_intent: item.paymentIntentId, limit: 100 },
        options
      )) {
        if (++scanned > 1000) {
          conflict = true;
          break;
        }
        if (existing.metadata?.refundRequestId === item.id) {
          if (refund) {
            conflict = true;
            conflictIds.push(refund.id, existing.id);
          }
          refund = existing;
        } else if (
          existing.status !== "failed" &&
          existing.status !== "canceled"
        ) {
          conflict = true;
          conflictIds.push(existing.id);
        }
      }
      if (conflict) {
        await db.transaction(async tx => {
          const booking = await lockBooking(tx, bookingId);
          const current = await lockCurrent(tx);
          await reviewProviderConflict(tx, booking, current, null, conflictIds);
        });
        return;
      }
      if (!refund) {
        if (
          noNewRefund ||
          Date.now() - item.requestedAt.getTime() >= 23 * 3600_000
        ) {
          await db.transaction(async tx => {
            const booking = await lockBooking(tx, bookingId);
            const current = await lockCurrent(tx);
            // The empty history snapshot must not erase a concurrent finance
            // review of a verified refund after a lost dispute.
            if (
              !["succeeded", "pending", "failed"].includes(current.status) &&
              !(
                current.status === "review_required" &&
                current.errorCode === REFUND_AFTER_LOST_DISPUTE
              )
            )
              await requireReview(
                tx,
                booking,
                current,
                "unknown_provider_outcome"
              );
          });
          return;
        }
        refund = await stripe.refunds.create(requestForItem(item), {
          ...options,
          idempotencyKey: `split-refund:${item.id}`,
        });
      }
    }
    const verified = refund;
    if (!verified)
      throw new Error(
        `Reconciliation reached settlement without a provider refund for item ${item.id}`
      );
    await db.transaction(async tx => {
      const booking = await lockBooking(tx, bookingId);
      const current = await lockCurrent(tx);
      if (!(await matchesOrReview(tx, booking, current, verified))) return;
      // Owner decision (N3): rechecked here under the booking lock, as the
      // dispute may have been lost while this call was with the provider.
      // Before the V4 rule below, so a flagged share gets the finance code.
      if (await reviewRefundAfterLostDispute(tx, booking, current, verified))
        return;
      // A previously unknown result may now be safely recovered from Stripe.
      if (
        current.status === "review_required" &&
        current.errorCode === "unknown_provider_outcome"
      ) {
        // Owner decision (V4): a flag that committed while a non-admin's
        // resume was in flight stays with the admin, as the check before the
        // provider call already requires. The refund is kept, so the admin's
        // resume retrieves that same verified refund by its id.
        if (actor && !isAdmin(actor.role)) {
          await tx
            .update(bookingRefundItems)
            .set({ refundId: verified.id, providerStatus: verified.status })
            .where(eq(bookingRefundItems.id, item.id));
          return;
        }
        await tx
          .update(bookingRefundItems)
          .set({ status: "requesting", errorCode: null })
          .where(eq(bookingRefundItems.id, item.id));
      }
      await recordVerifiedSplitRefund(
        tx,
        verified,
        `split-refund-reconcile:${verified.id}`
      );
    });
  } catch {
    // Never infer failure/no charge from a transport error, including a successful
    // provider response followed by a local transaction failure.
    await db.transaction(async tx => {
      await lockBooking(tx, bookingId);
      const current = await lockCurrent(tx);
      if (["queued", "requesting", "pending"].includes(current.status))
        await tx
          .update(bookingRefundItems)
          .set({
            errorCode: "provider_unavailable",
            nextAttemptAt: new Date(Date.now() + 60_000),
          })
          .where(eq(bookingRefundItems.id, item.id));
    });
  }
}

export async function resumeSplitRefundCancellation(
  input: { bookingId: number; splitId: number },
  actor: Actor
) {
  if (!actor) throw new TRPCError({ code: "UNAUTHORIZED" });
  await processItem(input.bookingId, input.splitId, actor);
  return getSplitRefundCancellation(input.bookingId, actor);
}

/** Runs only in the worker cron catalog, bounded to five independent shares per
 * minute. Due-time ordering prevents one pending bank refund starving the queue. */
export async function processPendingSplitRefunds() {
  const due = await dbOrThrow()
    .select()
    .from(bookingRefundItems)
    .where(
      and(
        inArray(bookingRefundItems.status, ["queued", "requesting", "pending"]),
        lte(bookingRefundItems.nextAttemptAt, new Date())
      )
    )
    .orderBy(bookingRefundItems.nextAttemptAt, bookingRefundItems.id)
    .limit(5);
  for (const item of due) await processItem(item.bookingId, item.splitId);
  return { scanned: due.length };
}

/** Admin queue exposes booked amounts and plan status; payer details remain in
 * the same owned detail endpoint used by the customer. */
export async function listSplitRefundCancellations(
  input: {
    beforeBookingId?: number;
    status?: "processing" | "completed" | "review_required";
  },
  actor: Actor
) {
  if (!actor || !isAdmin(actor.role))
    throw new TRPCError({ code: "FORBIDDEN" });
  const plans = await dbOrThrow()
    .select({
      bookingId: bookingRefundPlans.bookingId,
      status: bookingRefundPlans.status,
      refundAmount: bookingRefundPlans.refundAmount,
      cancellationFee: bookingRefundPlans.cancellationFee,
    })
    .from(bookingRefundPlans)
    .where(
      and(
        input.beforeBookingId
          ? lt(bookingRefundPlans.bookingId, input.beforeBookingId)
          : undefined,
        input.status ? eq(bookingRefundPlans.status, input.status) : undefined
      )
    )
    .orderBy(desc(bookingRefundPlans.bookingId))
    .limit(21);
  const items = plans.slice(0, 20);
  const last = items.at(-1);
  return {
    items,
    nextCursor: plans.length > 20 && last ? last.bookingId : null,
  };
}
