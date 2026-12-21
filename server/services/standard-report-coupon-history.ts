import { TRPCError } from "@trpc/server";
import { and, asc, eq, gte, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/mysql-core";
import {
  airports,
  bookings,
  flights,
  passengers,
  ticketCouponHistory,
  ticketCoupons,
} from "../../drizzle/schema";
import {
  STANDARD_REPORT_ROW_LIMIT,
  type StandardReportFilters,
  type StandardReportScope,
} from "../../shared/standard-reports";
import type { getDb } from "../db";
import { standardReportPeriod } from "./standard-report-utils";

type Reader = Pick<NonNullable<ReturnType<typeof getDb>>, "select">;
const origin = alias(airports, "history_origin");
const destination = alias(airports, "history_destination");

export function couponObservationCutoff(asOf: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf))
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Invalid coupon history cutoff",
    });
  const day = new Date(`${asOf}T00:00:00.000Z`);
  if (
    !Number.isFinite(day.getTime()) ||
    day.toISOString().slice(0, 10) !== asOf ||
    asOf > new Date().toISOString().slice(0, 10)
  )
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "Coupon history cutoff must be a valid UTC day, no later than today",
    });
  return new Date(day.getTime() + 86_400_000);
}

/** Observations are local database events, not carrier issue/usage evidence.
 * Every relation is checked even for an unscoped platform administrator. */
export async function readCouponHistory(
  db: Reader,
  scope: StandardReportScope,
  filters: StandardReportFilters,
  selection: {
    couponIds?: number[];
    bookingIds?: number[];
    before?: Date;
    onlyVoid?: boolean;
  } = {}
) {
  if (selection.couponIds?.length === 0 || selection.bookingIds?.length === 0)
    return [];
  const { start, end } = standardReportPeriod(filters);
  const rows = await db
    .select({
      historyEventId: ticketCouponHistory.id,
      historyEventKind: ticketCouponHistory.eventKind,
      observedAt: ticketCouponHistory.observedAt,
      previousStatus: ticketCouponHistory.previousStatus,
      status: ticketCouponHistory.status,
      previousFlightId: ticketCouponHistory.previousFlightId,
      couponId: ticketCouponHistory.couponId,
      bookingId: ticketCouponHistory.bookingId,
      passengerId: ticketCouponHistory.passengerId,
      flightId: ticketCouponHistory.flightId,
      ticketNumber: ticketCouponHistory.ticketNumber,
      couponNumber: ticketCouponHistory.couponNumber,
      currentStatus: ticketCoupons.status,
      couponCreatedAt: ticketCoupons.createdAt,
      bookingReference: bookings.bookingReference,
      pnr: bookings.pnr,
      firstName: passengers.firstName,
      lastName: passengers.lastName,
      flightNumber: flights.flightNumber,
      departureTime: flights.departureTime,
      origin: origin.code,
      originCity: origin.city,
      destination: destination.code,
      destinationCity: destination.city,
    })
    .from(ticketCouponHistory)
    .innerJoin(
      bookings,
      and(
        eq(bookings.id, ticketCouponHistory.bookingId),
        or(
          eq(bookings.tenantId, ticketCouponHistory.tenantId),
          and(isNull(bookings.tenantId), isNull(ticketCouponHistory.tenantId))
        )
      )
    )
    .innerJoin(
      ticketCoupons,
      and(
        eq(ticketCoupons.id, ticketCouponHistory.couponId),
        eq(ticketCoupons.bookingId, bookings.id),
        eq(ticketCoupons.passengerId, ticketCouponHistory.passengerId),
        eq(ticketCoupons.ticketNumber, ticketCouponHistory.ticketNumber),
        eq(ticketCoupons.couponNumber, ticketCouponHistory.couponNumber)
      )
    )
    .innerJoin(
      passengers,
      and(
        eq(passengers.id, ticketCouponHistory.passengerId),
        eq(passengers.bookingId, bookings.id),
        or(
          isNull(passengers.tenantId),
          eq(passengers.tenantId, bookings.tenantId)
        )
      )
    )
    .innerJoin(
      flights,
      and(
        eq(flights.id, ticketCouponHistory.flightId),
        or(
          eq(flights.tenantId, bookings.tenantId),
          and(isNull(flights.tenantId), isNull(bookings.tenantId))
        )
      )
    )
    .innerJoin(origin, eq(origin.id, flights.originId))
    .innerJoin(destination, eq(destination.id, flights.destinationId))
    .where(
      and(
        scope.tenantId === undefined
          ? undefined
          : eq(bookings.tenantId, scope.tenantId),
        isNull(bookings.deletedAt),
        selection.couponIds
          ? inArray(ticketCouponHistory.couponId, selection.couponIds)
          : undefined,
        selection.bookingIds
          ? inArray(ticketCouponHistory.bookingId, selection.bookingIds)
          : undefined,
        selection.before
          ? lt(ticketCouponHistory.observedAt, selection.before)
          : undefined,
        start ? gte(ticketCouponHistory.observedAt, start) : undefined,
        end ? lt(ticketCouponHistory.observedAt, end) : undefined,
        selection.onlyVoid
          ? and(
              eq(ticketCouponHistory.eventKind, "transition"),
              eq(ticketCouponHistory.status, "V"),
              sql`${ticketCouponHistory.previousStatus} <> 'V'`
            )
          : undefined,
        filters.bookingReference
          ? or(
              eq(
                bookings.bookingReference,
                filters.bookingReference.toUpperCase()
              ),
              eq(bookings.pnr, filters.bookingReference.toUpperCase())
            )
          : undefined,
        filters.ticketNumber
          ? eq(ticketCouponHistory.ticketNumber, filters.ticketNumber)
          : undefined,
        filters.couponNumber
          ? eq(ticketCouponHistory.couponNumber, filters.couponNumber)
          : undefined,
        filters.flightId
          ? eq(ticketCouponHistory.flightId, filters.flightId)
          : undefined,
        filters.origin
          ? or(
              eq(origin.code, filters.origin.toUpperCase()),
              eq(origin.city, filters.origin)
            )
          : undefined,
        filters.destination
          ? or(
              eq(destination.code, filters.destination.toUpperCase()),
              eq(destination.city, filters.destination)
            )
          : undefined
      )
    )
    .orderBy(asc(ticketCouponHistory.observedAt), asc(ticketCouponHistory.id))
    .limit(STANDARD_REPORT_ROW_LIMIT + 1);
  if (rows.length > STANDARD_REPORT_ROW_LIMIT)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Coupon history exceeds 10000 source rows; narrow the filters",
    });
  return rows;
}

export const COUPON_HISTORY_NOTE =
  "Coupon history records local database observations from capture activation onward. Timestamps are database statement times, not transaction commit times or external event effective times. Among observations before the cutoff, event sequence determines the last recorded state. Earlier states remain unknown; no legacy events are reconstructed from current status. History is erased with a purged parent coupon. Flight schedule fields describe the stored schedule, not a reconstructed past schedule. External carrier acceptance remains separate.";
