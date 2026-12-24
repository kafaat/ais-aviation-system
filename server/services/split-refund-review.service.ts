import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  bookings,
  bookingRefundItems,
  bookingRefundPlans,
} from "../../drizzle/schema";
import type { SettlementTx } from "./booking-settlement.service";
import { recordEvent } from "./outbox.service";
type Booking = typeof bookings.$inferSelect;
type Item = typeof bookingRefundItems.$inferSelect;
/** Callers hold the booking lock; shared by refund and dispute transactions. */
export async function updatePlanStatus(tx: SettlementTx, booking: Booking) {
  const [plan] = await tx
    .select()
    .from(bookingRefundPlans)
    .where(eq(bookingRefundPlans.bookingId, booking.id))
    .for("update");
  if (!plan) throw new Error("Refund plan missing");
  const items = await tx
    .select()
    .from(bookingRefundItems)
    .where(eq(bookingRefundItems.bookingId, booking.id))
    .orderBy(bookingRefundItems.splitId)
    .for("update");
  const status = items.some(i =>
    ["failed", "review_required"].includes(i.status)
  )
    ? "review_required"
    : items.length >= 2 && items.every(i => i.status === "succeeded")
      ? "completed"
      : "processing";
  if (status === plan.status) return;
  await tx
    .update(bookingRefundPlans)
    .set({ status })
    .where(eq(bookingRefundPlans.bookingId, booking.id));
  await recordEvent(tx, {
    aggregateType: "booking",
    aggregateId: booking.id,
    tenantId: booking.tenantId,
    eventType: `booking.split_refund_${status}`,
    payload: {
      bookingId: booking.id,
      planId: plan.id,
      refundAmount: plan.refundAmount,
      cancellationFee: plan.cancellationFee,
    },
  });
}
export async function requireReview(
  tx: SettlementTx,
  booking: Booking,
  item: Item,
  code: string
) {
  if (item.status === "review_required" && item.errorCode === code) return;
  await tx
    .update(bookingRefundItems)
    .set({ status: "review_required", errorCode: code })
    .where(eq(bookingRefundItems.id, item.id));
  await recordEvent(tx, {
    aggregateType: "booking",
    aggregateId: booking.id,
    tenantId: booking.tenantId,
    eventType: "booking.split_refund_item_review",
    payload: {
      bookingId: booking.id,
      splitId: item.splitId,
      requestId: item.id,
      code,
    },
  });
  await updatePlanStatus(tx, booking);
}
/** One id per share, code and conflicting refund, in UUID form (version 8). */
function conflictEventId(item: Item, code: string, refundId: string | null) {
  const hex = createHash("sha256")
    .update(JSON.stringify([item.id, code, refundId]))
    .digest("hex");
  const variant = "89ab"[parseInt(hex[16], 16) % 4];
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `8${hex.slice(13, 16)}`,
    `${variant}${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join("-");
}
/** Report a conflicting provider refund on a share finance already reviews,
 * leaving the share's own review code, refund and status as they are. Each
 * conflicting refund is reported once, however many events the provider sends
 * for it: the outbox's unique event id decides, not a read, because a
 * transaction that waited for the booking lock still reads its old snapshot. */
export async function recordReviewConflict(
  tx: SettlementTx,
  booking: Booking,
  item: Item,
  code: string,
  refundId: string | null
) {
  await recordEvent(tx, {
    eventId: conflictEventId(item, code, refundId),
    aggregateType: "booking",
    aggregateId: booking.id,
    tenantId: booking.tenantId,
    eventType: "booking.split_refund_item_review",
    payload: {
      bookingId: booking.id,
      splitId: item.splitId,
      requestId: item.id,
      code,
      conflictingRefundId: refundId,
    },
  });
}
