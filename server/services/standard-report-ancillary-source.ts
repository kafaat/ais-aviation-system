import { TRPCError } from "@trpc/server";
import { and, asc, eq, exists, inArray, isNull, or, sql } from "drizzle-orm";
import {
  bookingFareComponents,
  bookings,
  bookingSegments,
  flights,
  passengers,
} from "../../drizzle/schema";
import { STANDARD_REPORT_ROW_LIMIT } from "../../shared/standard-reports";
import type { getDb } from "../db";

type Reader = Pick<NonNullable<Awaited<ReturnType<typeof getDb>>>, "select">;
export interface AncillaryValueInput {
  id: number;
  bookingId: number;
  passengerId: number | null;
  segmentId: number | null;
  totalPriceMinor: number;
}
export interface AncillaryValueSource {
  saleCurrency: string | null;
  sourceComponentId: number | null;
  valueSourceState:
    "matched" | "missing_source" | "ambiguous_source" | "inconsistent_source";
}

/** Resolve the already-persisted purchase snapshot inside the caller's read
 * transaction. Catalog currency, funding identifiers and booking totals are
 * never substitutes. A reversed component still describes the original sale;
 * it is not evidence of an item-level cash refund. Inputs must be tenant-scoped. */
export async function readAncillaryValueSources(
  db: Reader,
  purchases: AncillaryValueInput[]
): Promise<Map<number, AncillaryValueSource>> {
  if (!purchases.length) return new Map();
  if (purchases.length > STANDARD_REPORT_ROW_LIMIT)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Narrow the report filters",
    });
  const rows = await db
    .select({
      id: bookingFareComponents.id,
      bookingId: bookingFareComponents.bookingId,
      passengerId: bookingFareComponents.passengerId,
      segmentId: bookingFareComponents.bookingSegmentId,
      reference: bookingFareComponents.sourceReference,
      amount: bookingFareComponents.amount,
      currency: bookingFareComponents.currency,
    })
    .from(bookingFareComponents)
    .innerJoin(bookings, eq(bookings.id, bookingFareComponents.bookingId))
    .innerJoin(
      flights,
      and(
        eq(flights.id, bookingFareComponents.flightId),
        or(
          eq(flights.tenantId, bookings.tenantId),
          and(isNull(flights.tenantId), isNull(bookings.tenantId))
        )
      )
    )
    .where(
      and(
        inArray(bookingFareComponents.bookingId, [
          ...new Set(purchases.map(row => row.bookingId)),
        ]),
        inArray(
          bookingFareComponents.sourceReference,
          purchases.map(row => String(row.id))
        ),
        eq(bookingFareComponents.source, "ancillary_catalog"),
        eq(bookingFareComponents.componentType, "ancillary"),
        or(
          isNull(bookingFareComponents.tenantId),
          eq(bookingFareComponents.tenantId, bookings.tenantId)
        ),
        or(
          isNull(bookingFareComponents.passengerId),
          exists(
            db
              .select({ one: sql`1` })
              .from(passengers)
              .where(
                and(
                  eq(passengers.id, bookingFareComponents.passengerId),
                  eq(passengers.bookingId, bookings.id),
                  or(
                    isNull(passengers.tenantId),
                    eq(passengers.tenantId, bookings.tenantId)
                  )
                )
              )
          )
        ),
        or(
          and(
            isNull(bookingFareComponents.bookingSegmentId),
            eq(bookingFareComponents.flightId, bookings.flightId)
          ),
          exists(
            db
              .select({ one: sql`1` })
              .from(bookingSegments)
              .where(
                and(
                  eq(
                    bookingSegments.id,
                    bookingFareComponents.bookingSegmentId
                  ),
                  eq(bookingSegments.bookingId, bookings.id),
                  eq(bookingSegments.flightId, bookingFareComponents.flightId)
                )
              )
          )
        )
      )
    )
    .orderBy(asc(bookingFareComponents.id))
    .limit(STANDARD_REPORT_ROW_LIMIT + 1);
  if (rows.length > STANDARD_REPORT_ROW_LIMIT)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "Purchase value sources exceed the report limit; narrow the filters",
    });
  const byPurchase = new Map<string, typeof rows>();
  for (const row of rows) {
    const key = `${row.bookingId}/${row.reference}`;
    const matches = byPurchase.get(key) ?? [];
    matches.push(row);
    byPurchase.set(key, matches);
  }
  return new Map(
    purchases.map(purchase => {
      const candidates =
        byPurchase.get(`${purchase.bookingId}/${purchase.id}`) ?? [];
      const source = candidates.length === 1 ? candidates[0] : undefined;
      const matched = Boolean(
        source &&
        Number.isSafeInteger(source.amount) &&
        Number.isSafeInteger(purchase.totalPriceMinor) &&
        source.amount === purchase.totalPriceMinor &&
        source.passengerId === purchase.passengerId &&
        source.segmentId === purchase.segmentId &&
        typeof source.currency === "string" &&
        /^[A-Z]{3}$/.test(source.currency)
      );
      return [
        purchase.id,
        {
          saleCurrency: matched && source ? source.currency : null,
          sourceComponentId: matched && source ? source.id : null,
          valueSourceState: matched
            ? "matched"
            : candidates.length === 0
              ? "missing_source"
              : candidates.length > 1
                ? "ambiguous_source"
                : "inconsistent_source",
        },
      ];
    })
  );
}
