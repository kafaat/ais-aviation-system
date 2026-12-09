import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { drizzle } from "drizzle-orm/mysql-proxy";
import type { SQLInputValue } from "node:sqlite";
import {
  bookings,
  bookingSegments,
  bookingAncillaries,
  flights,
} from "../../drizzle/schema";
import { authorityRelationalFixture } from "../__tests__/helpers/authority-relational-fixture";

const state = vi.hoisted(() => ({
  db: null as unknown,
  summary: vi.fn(),
}));
vi.mock("../db", () => ({ getDb: () => state.db }));
vi.mock("./financial-reporting.service", async importOriginal => ({
  ...(await importOriginal<typeof import("./financial-reporting.service")>()),
  getFinancialSummary: state.summary,
}));
import { getAncillaryMetrics, getKPIMetrics } from "./analytics.service";

let fixture: ReturnType<typeof authorityRelationalFixture>;
const returnedRows: number[] = [];
const startDate = new Date("2026-11-01T00:00:00.000Z");
const endDate = new Date("2026-11-30T23:59:59.999Z");
const financial = {
  billedAmount: 16000,
  collectedAmount: 12345,
  nonCashFundedAmount: 800,
  nonCashRefundedAmount: 100,
  refundedAmount: 2469,
  netCollectedAmount: 9876,
  earnedRevenue: null,
  unreconciledBookings: 2,
  unclassifiedEntries: 1,
  currency: "SAR" as const,
  amountUnit: "minor" as const,
};

beforeEach(() => {
  fixture = authorityRelationalFixture([
    bookings,
    bookingSegments,
    bookingAncillaries,
    flights,
  ]);
  returnedRows.length = 0;
  // Execute the service's real MySQL Drizzle SQL on the relational fixture,
  // counting the result rows actually transferred to the service. These
  // SELECT statements need no dialect rewrite and do not simulate row locks.
  state.db = drizzle(async (query, params) => {
    const statement = fixture.sqlite.prepare(query);
    statement.setReturnArrays(true);
    const rows = statement.all(...(params as SQLInputValue[])) as unknown[][];
    returnedRows.push(rows.length);
    return { rows };
  });
  state.summary.mockReset().mockResolvedValue(financial);
});

afterEach(() => fixture.sqlite.close());

function flight(id: number, economySeats = 100, businessSeats = 0) {
  fixture.insert(flights, { id, economySeats, businessSeats });
}

function booking(
  id: number,
  flightId: number,
  numberOfPassengers: number,
  status = "confirmed",
  createdAt = "2026-11-02 12:00:00.000",
  deletedAt: string | null = null
) {
  fixture.insert(bookings, {
    id,
    flightId,
    numberOfPassengers,
    status,
    createdAt,
    deletedAt,
  });
}

function cohort() {
  flight(1, 100, 20);
  flight(2, 80);
  flight(3, 200);
  booking(1, 1, 3);
  booking(2, 1, 2, "completed");
  booking(3, 1, 7, "cancelled");
  booking(4, 1, 4, "pending");
  booking(5, 1, 2, "confirmed", undefined, "2026-11-03 00:00:00.000");
  booking(6, 1, 1, "confirmed", "2020-01-02 12:00:00.000");
  for (const [id, bookingId, flightId, status] of [
    [1, 1, 1, "confirmed"],
    [2, 1, 2, "completed"],
    [3, 1, 2, "confirmed"], // Duplicate membership must not double seats.
    [4, 6, 1, "cancelled"],
    [5, 6, 3, "confirmed"],
  ] as const)
    fixture.insert(bookingSegments, { id, bookingId, flightId, status });
}

describe("bounded SQL KPI aggregation", () => {
  it("preserves multi-sector membership, capacity and ledger values", async () => {
    cohort();
    expect(await getKPIMetrics()).toEqual({
      ...financial,
      totalBookings: 6,
      totalPassengers: 19,
      cancellationRate: 16.7,
      // 5 + 3 + 1 sold seats; each eligible flight contributes capacity once.
      averageOccupancyRate: 2.3,
      totalRevenue: financial.netCollectedAmount,
    });
    expect(state.summary).toHaveBeenCalledWith({
      startDate: undefined,
      endDate: undefined,
    });
  });

  it("keeps independent date bounds and zeroes an empty cohort", async () => {
    cohort();
    expect(await getKPIMetrics(startDate, endDate)).toMatchObject({
      totalBookings: 5,
      totalPassengers: 18,
      cancellationRate: 20,
      averageOccupancyRate: 4,
    });
    expect(
      await getKPIMetrics(undefined, new Date("2020-12-31"))
    ).toMatchObject({
      totalBookings: 1,
      totalPassengers: 1,
      averageOccupancyRate: 0.5,
      cancellationRate: 0,
    });
    expect(await getKPIMetrics(new Date("2030-01-01"))).toMatchObject({
      totalBookings: 0,
      totalPassengers: 0,
      averageOccupancyRate: 0,
      cancellationRate: 0,
    });
  });

  it("counts cancellations in the same booking aggregate", async () => {
    cohort();
    await getKPIMetrics(startDate, endDate);
    expect(returnedRows).toEqual([1, 1]);
  });

  it("returns two aggregate rows even for hundreds of sold flights", async () => {
    for (let id = 1; id <= 275; id++) {
      flight(id);
      booking(id, id, 1);
    }
    expect(await getKPIMetrics()).toMatchObject({
      totalBookings: 275,
      totalPassengers: 275,
      averageOccupancyRate: 1,
      cancellationRate: 0,
    });
    expect(returnedRows).toEqual([1, 1]);
  });

  it("handles empty data and zero capacity without NaN", async () => {
    expect(await getKPIMetrics()).toMatchObject({
      totalBookings: 0,
      totalPassengers: 0,
      averageOccupancyRate: 0,
      cancellationRate: 0,
    });
    flight(1, 0);
    booking(1, 1, 2);
    expect(await getKPIMetrics()).toMatchObject({
      totalBookings: 1,
      totalPassengers: 2,
      averageOccupancyRate: 0,
    });
  });

  it("aggregates funded fees and distinct attached bookings in one read", async () => {
    cohort();
    for (const [id, bookingId, quantity, totalPrice, status, fundedAt] of [
      [1, 1, 2, 4000, "active", "2026-11-02 12:00:00.000"],
      [2, 1, 1, 1000, "active", "2026-11-02 12:00:00.000"],
      [3, 2, 1, 1000, "active", "2026-11-02 12:00:00.000"],
      [4, 3, 9, 9000, "cancelled", "2026-11-02 12:00:00.000"],
      [5, 4, 8, 8000, "active", null],
      [6, 6, 1, 3000, "active", "2020-01-02 12:00:00.000"],
    ] as const)
      fixture.insert(bookingAncillaries, {
        id,
        bookingId,
        quantity,
        totalPrice,
        status,
        fundedAt,
      });
    // Five cohort bookings, two with funded active fees. Two sectors and
    // repeated segment membership never multiply the booking's 5,000 fee.
    expect(await getAncillaryMetrics(startDate, endDate)).toEqual({
      totalAncillaryRevenue: 6000,
      totalAncillariesSold: 4,
      ancillaryAttachmentRate: 40,
      averageAncillaryRevenuePerBooking: 1200,
    });
    expect(returnedRows).toEqual([1, 1]);
  });

  it("preserves database and period validation failures", async () => {
    await expect(getKPIMetrics(endDate, startDate)).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    expect(returnedRows).toEqual([]);
    expect(state.summary).not.toHaveBeenCalled();
    state.db = null;
    await expect(getKPIMetrics()).rejects.toMatchObject({
      code: "INTERNAL_SERVER_ERROR",
    });
  });
});
