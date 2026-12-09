import { getFinancialDays } from "./financial-reporting.service";
import { escapeCSV } from "../../shared/csv";
import { emitLineageEvent, exportRunId } from "./lineage.service";
import {
  EXPORT_INPUT_TABLES,
  LINEAGE_NAMESPACE,
  LINEAGE_PRODUCER,
  LINEAGE_SCHEMA_URL,
} from "../../shared/lineage";
import { createHash, randomUUID } from "node:crypto";
/**
 * Data Warehouse Export Service
 *
 * Provides data export functionality for BI/ETL pipelines.
 * Supports CSV, JSON, and JSON Lines (Parquet-like streaming) formats.
 * Includes incremental export via last_export_timestamp tracking.
 */

import { TRPCError } from "@trpc/server";
import { getDb } from "../db";
import {
  bookings,
  flights,
  airports,
  airlines,
  users,
  warehouseExports,
  warehouseSchedules,
} from "../../drizzle/schema";
import {
  eq,
  and,
  gte,
  lte,
  desc,
  sql,
  gt,
  getTableColumns,
  isNotNull,
} from "drizzle-orm";

// ============================================================================
// Types
// ============================================================================

export type ExportFormat = "csv" | "json" | "jsonl";

export type ExportType =
  "bookings" | "flights" | "revenue" | "customers" | "operational";

export type ExportStatus = "pending" | "processing" | "completed" | "failed";

export type ScheduleFrequency = "daily" | "weekly" | "monthly";

export interface DateRange {
  startDate: Date;
  endDate: Date;
}

export interface ExportOptions {
  dateRange: DateRange;
  format: ExportFormat;
  incremental?: boolean;
  lastExportTimestamp?: Date;
}

/** Persistent representation of a data warehouse export record */
export interface DataWarehouseExport {
  id: number;
  checksum: string | null;
  exportType: ExportType;
  dateRangeStart: Date;
  dateRangeEnd: Date;
  format: ExportFormat;
  status: ExportStatus;
  filePath: string | null;
  recordCount: number;
  fileSize: number;
  createdBy: number;
  createdAt: Date;
  completedAt: Date | null;
  errorMessage?: string | null;
}

/** Persistent representation of a scheduled export */
export interface DataWarehouseSchedule {
  id: number;
  createdBy: number;
  name: string;
  exportType: ExportType;
  frequency: ScheduleFrequency;
  format: ExportFormat;
  lastRunAt: Date | null;
  nextRunAt: Date;
  isActive: boolean;
  config: Record<string, unknown>;
  createdAt: Date;
}

export interface ETLManifest {
  version: string;
  generatedAt: string;
  exports: Array<{
    exportId: number;
    exportType: ExportType;
    format: ExportFormat;
    filePath: string;
    recordCount: number;
    fileSize: number;
    dateRangeStart: string;
    dateRangeEnd: string;
    checksum: string;
  }>;
  totalRecords: number;
  totalSize: number;
}

export interface ExportResult {
  data: string;
  recordCount: number;
  fileSize: number;
}

// ============================================================================
// Persistent export metadata and bounded content, shared by all replicas.
// ============================================================================
const {
  content: _contentColumn,
  attemptToken: _attemptToken,
  attemptLeaseUntil: _attemptLeaseUntil,
  ...exportColumns
} = getTableColumns(warehouseExports);
async function warehouseDb() {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  return db;
}
const MAX_EXPORT_ROWS = 50_000;
const MAX_EXPORT_BYTES = 8 * 1024 * 1024;
const EXPORT_ATTEMPT_LEASE_SECONDS = 15 * 60;
const EXPORT_ATTEMPT_RENEWAL_MS = 30_000;

function validateIncrementalExport(
  type: ExportType,
  incremental?: boolean,
  cursor?: Date
) {
  if (!incremental) return;
  if (type !== "flights" && type !== "bookings")
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Incremental export is not supported for ${type}`,
    });
  if (!cursor || !Number.isFinite(cursor.getTime()))
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Incremental export requires a valid last export timestamp",
    });
}

// ============================================================================
// Export: Bookings Data
// ============================================================================

/**
 * Export bookings with passenger and payment details for data warehouse ingestion.
 * Supports incremental exports by filtering on updatedAt > lastExportTimestamp.
 */
export async function exportBookingsData(
  options: ExportOptions
): Promise<ExportResult> {
  validateIncrementalExport(
    "bookings",
    options.incremental,
    options.lastExportTimestamp
  );
  const db = await getDb();
  if (!db) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Database not available",
    });
  }

  const { dateRange, format, incremental, lastExportTimestamp } = options;

  const conditions = [
    gte(bookings.createdAt, dateRange.startDate),
    lte(bookings.createdAt, dateRange.endDate),
  ];

  if (incremental && lastExportTimestamp) {
    conditions.push(gt(bookings.updatedAt, lastExportTimestamp));
  }

  const results = await db
    .select({
      bookingId: bookings.id,
      bookingReference: bookings.bookingReference,
      pnr: bookings.pnr,
      userId: bookings.userId,
      flightId: bookings.flightId,
      status: bookings.status,
      cabinClass: bookings.cabinClass,
      numberOfPassengers: bookings.numberOfPassengers,
      totalAmount: bookings.totalAmount,
      paymentStatus: bookings.paymentStatus,
      checkedIn: bookings.checkedIn,
      createdAt: bookings.createdAt,
      updatedAt: bookings.updatedAt,
      flightNumber: flights.flightNumber,
      originCode: sql<string>`origin_airport.code`,
      originCity: sql<string>`origin_airport.city`,
      destinationCode: sql<string>`dest_airport.code`,
      destinationCity: sql<string>`dest_airport.city`,
      departureTime: flights.departureTime,
      arrivalTime: flights.arrivalTime,
      airlineCode: airlines.code,
      airlineName: airlines.name,
      passengerCount: sql<number>`(SELECT COUNT(*) FROM passengers p WHERE p.bookingId = ${bookings.id})`,
      paymentAmount: sql<number>`(SELECT SUM(pay.amount) FROM payments pay WHERE pay.bookingId = ${bookings.id})`,
      paymentMethod: sql<string>`(SELECT pay.method FROM payments pay WHERE pay.bookingId = ${bookings.id} LIMIT 1)`,
    })
    .from(bookings)
    .leftJoin(flights, eq(bookings.flightId, flights.id))
    .leftJoin(airlines, eq(flights.airlineId, airlines.id))
    .leftJoin(
      sql`${airports} AS origin_airport`,
      sql`origin_airport.id = ${flights.originId}`
    )
    .leftJoin(
      sql`${airports} AS dest_airport`,
      sql`dest_airport.id = ${flights.destinationId}`
    )
    .where(and(...conditions))
    .orderBy(desc(bookings.createdAt))
    // Hard limit to prevent excessive memory usage in export queries
    .limit(MAX_EXPORT_ROWS + 1);

  if (results.length > MAX_EXPORT_ROWS) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "Export exceeds the 50,000-row limit; narrow the date range",
    });
  }

  const data = formatExportData(
    results,
    format,
    [
      "bookingId",
      "bookingReference",
      "pnr",
      "userId",
      "flightId",
      "status",
      "cabinClass",
      "numberOfPassengers",
      "totalAmount",
      "paymentStatus",
      "checkedIn",
      "createdAt",
      "updatedAt",
      "flightNumber",
      "originCode",
      "originCity",
      "destinationCode",
      "destinationCity",
      "departureTime",
      "arrivalTime",
      "airlineCode",
      "airlineName",
      "passengerCount",
      "paymentAmount",
      "paymentMethod",
    ],
    row => [
      String(row.bookingId || ""),
      row.bookingReference || "",
      row.pnr || "",
      String(row.userId || ""),
      String(row.flightId || ""),
      row.status || "",
      row.cabinClass || "",
      String(row.numberOfPassengers || 0),
      String(row.totalAmount || 0),
      row.paymentStatus || "",
      String(row.checkedIn ? 1 : 0),
      row.createdAt ? new Date(row.createdAt).toISOString() : "",
      row.updatedAt ? new Date(row.updatedAt).toISOString() : "",
      row.flightNumber || "",
      row.originCode || "",
      row.originCity || "",
      row.destinationCode || "",
      row.destinationCity || "",
      row.departureTime ? new Date(row.departureTime).toISOString() : "",
      row.arrivalTime ? new Date(row.arrivalTime).toISOString() : "",
      row.airlineCode || "",
      row.airlineName || "",
      String(row.passengerCount || 0),
      String(row.paymentAmount || 0),
      row.paymentMethod || "",
    ]
  );

  return {
    data,
    recordCount: results.length,
    fileSize: Buffer.byteLength(data, "utf-8"),
  };
}

// ============================================================================
// Export: Flights Data
// ============================================================================

/**
 * Export flights with load factors and delay metrics for warehouse analysis.
 */
export async function exportFlightsData(
  options: ExportOptions
): Promise<ExportResult> {
  validateIncrementalExport(
    "flights",
    options.incremental,
    options.lastExportTimestamp
  );
  const db = await getDb();
  if (!db) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Database not available",
    });
  }

  const { dateRange, format, incremental, lastExportTimestamp } = options;

  const conditions = [
    gte(flights.departureTime, dateRange.startDate),
    lte(flights.departureTime, dateRange.endDate),
  ];

  if (incremental && lastExportTimestamp) {
    conditions.push(gt(flights.updatedAt, lastExportTimestamp));
  }

  const results = await db
    .select({
      flightId: flights.id,
      flightNumber: flights.flightNumber,
      airlineCode: airlines.code,
      airlineName: airlines.name,
      originCode: sql<string>`origin_airport.code`,
      originCity: sql<string>`origin_airport.city`,
      originCountry: sql<string>`origin_airport.country`,
      destinationCode: sql<string>`dest_airport.code`,
      destinationCity: sql<string>`dest_airport.city`,
      destinationCountry: sql<string>`dest_airport.country`,
      departureTime: flights.departureTime,
      arrivalTime: flights.arrivalTime,
      aircraftType: flights.aircraftType,
      status: flights.status,
      economySeats: flights.economySeats,
      businessSeats: flights.businessSeats,
      economyAvailable: flights.economyAvailable,
      businessAvailable: flights.businessAvailable,
      economyPrice: flights.economyPrice,
      businessPrice: flights.businessPrice,
      totalBookings: sql<number>`(SELECT COUNT(*) FROM bookings b WHERE b.flightId = ${flights.id} AND b.status != 'cancelled')`,
      delayMinutes: sql<number>`(SELECT fsh.delayMinutes FROM flight_status_history fsh WHERE fsh.flightId = ${flights.id} AND fsh.newStatus = 'delayed' ORDER BY fsh.createdAt DESC LIMIT 1)`,
    })
    .from(flights)
    .leftJoin(airlines, eq(flights.airlineId, airlines.id))
    .leftJoin(
      sql`${airports} AS origin_airport`,
      sql`origin_airport.id = ${flights.originId}`
    )
    .leftJoin(
      sql`${airports} AS dest_airport`,
      sql`dest_airport.id = ${flights.destinationId}`
    )
    .where(and(...conditions))
    .orderBy(desc(flights.departureTime))
    // Hard limit to prevent excessive memory usage in export queries
    .limit(MAX_EXPORT_ROWS + 1);

  if (results.length > MAX_EXPORT_ROWS) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "Export exceeds the 50,000-row limit; narrow the date range",
    });
  }

  const processedRows = results.map(row => {
    const totalSeats = (row.economySeats || 0) + (row.businessSeats || 0);
    const totalAvailable =
      (row.economyAvailable || 0) + (row.businessAvailable || 0);
    const bookedSeats = totalSeats - totalAvailable;
    const loadFactor = totalSeats > 0 ? (bookedSeats / totalSeats) * 100 : 0;
    const economyLoadFactor =
      (row.economySeats || 0) > 0
        ? (((row.economySeats || 0) - (row.economyAvailable || 0)) /
            (row.economySeats || 1)) *
          100
        : 0;
    const businessLoadFactor =
      (row.businessSeats || 0) > 0
        ? (((row.businessSeats || 0) - (row.businessAvailable || 0)) /
            (row.businessSeats || 1)) *
          100
        : 0;

    return {
      ...row,
      totalSeats,
      bookedSeats,
      loadFactor: Math.round(loadFactor * 10) / 10,
      economyLoadFactor: Math.round(economyLoadFactor * 10) / 10,
      businessLoadFactor: Math.round(businessLoadFactor * 10) / 10,
    };
  });

  const headers = [
    "flightId",
    "flightNumber",
    "airlineCode",
    "airlineName",
    "originCode",
    "originCity",
    "originCountry",
    "destinationCode",
    "destinationCity",
    "destinationCountry",
    "departureTime",
    "arrivalTime",
    "aircraftType",
    "status",
    "economySeats",
    "businessSeats",
    "economyAvailable",
    "businessAvailable",
    "economyPrice",
    "businessPrice",
    "totalSeats",
    "bookedSeats",
    "loadFactor",
    "economyLoadFactor",
    "businessLoadFactor",
    "totalBookings",
    "delayMinutes",
  ];

  const data = formatExportData(processedRows, format, headers, row => [
    String(row.flightId || ""),
    row.flightNumber || "",
    row.airlineCode || "",
    row.airlineName || "",
    row.originCode || "",
    row.originCity || "",
    row.originCountry || "",
    row.destinationCode || "",
    row.destinationCity || "",
    row.destinationCountry || "",
    row.departureTime ? new Date(row.departureTime).toISOString() : "",
    row.arrivalTime ? new Date(row.arrivalTime).toISOString() : "",
    row.aircraftType || "",
    row.status || "",
    String(row.economySeats || 0),
    String(row.businessSeats || 0),
    String(row.economyAvailable || 0),
    String(row.businessAvailable || 0),
    String(row.economyPrice || 0),
    String(row.businessPrice || 0),
    String(row.totalSeats || 0),
    String(row.bookedSeats || 0),
    String(row.loadFactor || 0),
    String(row.economyLoadFactor || 0),
    String(row.businessLoadFactor || 0),
    String(row.totalBookings || 0),
    String(row.delayMinutes ?? ""),
  ]);

  return {
    data,
    recordCount: processedRows.length,
    fileSize: Buffer.byteLength(data, "utf-8"),
  };
}

// ============================================================================
// Export: Revenue Data
// ============================================================================

/**
 * Export revenue breakdown by route, cabin class, and payment channel.
 */
export async function exportRevenueData(
  options: ExportOptions
): Promise<ExportResult> {
  if (options.incremental)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "Financial exports require a complete posting period; incremental invoice timestamps are not settlement cursors",
    });
  const rows = await getFinancialDays(options.dateRange);
  const headers = [
    "date",
    "currency",
    "amountUnit",
    "billedAmount",
    "collectedAmount",
    "refundedAmount",
    "netCollectedAmount",
    "earnedRevenue",
    "bookings",
    "unreconciledBookings",
    "unclassifiedEntries",
  ];
  const data = formatExportData(rows, options.format, headers, row => [
    row.date,
    row.currency,
    row.amountUnit,
    String(row.billedAmount),
    String(row.collectedAmount),
    String(row.refundedAmount),
    String(row.netCollectedAmount),
    "",
    String(row.bookings),
    String(row.unreconciledBookings),
    String(row.unclassifiedEntries),
  ]);
  return {
    data,
    recordCount: rows.length,
    fileSize: Buffer.byteLength(data, "utf-8"),
  };
}

// ============================================================================
// Export: Customer Data (Anonymized)
// ============================================================================

/**
 * Export anonymized customer analytics data.
 * Personal information is hashed/omitted for privacy compliance.
 */
export async function exportCustomerData(
  options: ExportOptions
): Promise<ExportResult> {
  validateIncrementalExport(
    "customers",
    options.incremental,
    options.lastExportTimestamp
  );
  const db = await getDb();
  if (!db) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Database not available",
    });
  }

  const { dateRange, format } = options;

  const results = await db
    .select({
      // Hashed in Node below: MySQL 9.7 removed MD5(). The digest and its
      // format are unchanged, so downstream joins on the pseudonym still hold.
      userId: users.id,
      userRole: users.role,
      registrationDate: sql<string>`DATE(${users.createdAt})`,
      lastActivity: sql<string>`DATE(${users.lastSignedIn})`,
      totalBookings: sql<number>`COUNT(DISTINCT ${bookings.id})`,
      totalSpend: sql<number>`COALESCE(SUM(${bookings.totalAmount}), 0)`,
      avgBookingValue: sql<number>`COALESCE(AVG(${bookings.totalAmount}), 0)`,
      totalPassengers: sql<number>`COALESCE(SUM(${bookings.numberOfPassengers}), 0)`,
      confirmedBookings: sql<number>`SUM(CASE WHEN ${bookings.status} = 'confirmed' THEN 1 ELSE 0 END)`,
      cancelledBookings: sql<number>`SUM(CASE WHEN ${bookings.status} = 'cancelled' THEN 1 ELSE 0 END)`,
      preferredCabin: sql<string>`(SELECT b2.cabinClass FROM bookings b2 WHERE b2.userId = ${users.id} GROUP BY b2.cabinClass ORDER BY COUNT(*) DESC LIMIT 1)`,
      daysSinceRegistration: sql<number>`DATEDIFF(NOW(), ${users.createdAt})`,
    })
    .from(users)
    .leftJoin(
      bookings,
      and(
        eq(bookings.userId, users.id),
        gte(bookings.createdAt, dateRange.startDate),
        lte(bookings.createdAt, dateRange.endDate)
      )
    )
    .groupBy(users.id, users.role, users.createdAt, users.lastSignedIn)
    .orderBy(desc(sql`COUNT(DISTINCT ${bookings.id})`))
    // Hard limit to prevent excessive memory usage in export queries
    .limit(MAX_EXPORT_ROWS + 1);

  if (results.length > MAX_EXPORT_ROWS) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "Customer export exceeds 50,000 users. The date range filters booking metrics and includes all users.",
    });
  }

  const headers = [
    "anonymizedUserId",
    "userRole",
    "registrationDate",
    "lastActivity",
    "totalBookings",
    "totalSpend",
    "avgBookingValue",
    "totalPassengers",
    "confirmedBookings",
    "cancelledBookings",
    "preferredCabin",
    "daysSinceRegistration",
  ];

  const data = formatExportData(results, format, headers, row => [
    anonymizeUserId(row.userId),
    row.userRole || "",
    row.registrationDate || "",
    row.lastActivity || "",
    String(row.totalBookings || 0),
    String(row.totalSpend || 0),
    String(Math.round(Number(row.avgBookingValue) || 0)),
    String(row.totalPassengers || 0),
    String(row.confirmedBookings || 0),
    String(row.cancelledBookings || 0),
    row.preferredCabin || "",
    String(row.daysSinceRegistration || 0),
  ]);

  return {
    data,
    recordCount: results.length,
    fileSize: Buffer.byteLength(data, "utf-8"),
  };
}

// ============================================================================
// Export: Operational Data
// ============================================================================

/**
 * Export operational metrics: on-time performance, load factors, utilization.
 */
export async function exportOperationalData(
  options: ExportOptions
): Promise<ExportResult> {
  validateIncrementalExport(
    "operational",
    options.incremental,
    options.lastExportTimestamp
  );
  const db = await getDb();
  if (!db) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Database not available",
    });
  }

  const { dateRange, format } = options;

  const results = await db
    .select({
      date: sql<string>`DATE(${flights.departureTime})`,
      airlineCode: airlines.code,
      totalFlights: sql<number>`COUNT(DISTINCT ${flights.id})`,
      scheduledFlights: sql<number>`SUM(CASE WHEN ${flights.status} = 'scheduled' THEN 1 ELSE 0 END)`,
      completedFlights: sql<number>`SUM(CASE WHEN ${flights.status} = 'completed' THEN 1 ELSE 0 END)`,
      delayedFlights: sql<number>`SUM(CASE WHEN ${flights.status} = 'delayed' THEN 1 ELSE 0 END)`,
      cancelledFlights: sql<number>`SUM(CASE WHEN ${flights.status} = 'cancelled' THEN 1 ELSE 0 END)`,
      totalCapacity: sql<number>`SUM(${flights.economySeats} + ${flights.businessSeats})`,
      totalAvailable: sql<number>`SUM(${flights.economyAvailable} + ${flights.businessAvailable})`,
      avgLoadFactor: sql<number>`AVG(
        CASE WHEN (${flights.economySeats} + ${flights.businessSeats}) > 0
        THEN ((${flights.economySeats} + ${flights.businessSeats}) - (${flights.economyAvailable} + ${flights.businessAvailable}))
             / (${flights.economySeats} + ${flights.businessSeats}) * 100
        ELSE 0 END
      )`,
      totalRevenue: sql<number>`(
        SELECT COALESCE(SUM(b.totalAmount), 0)
        FROM bookings b
        WHERE b.flightId IN (
          SELECT f2.id FROM flights f2
          WHERE f2.airlineId = ${airlines.id}
          AND DATE(f2.departureTime) = DATE(${flights.departureTime})
        )
        AND b.status != 'cancelled'
      )`,
    })
    .from(flights)
    .leftJoin(airlines, eq(flights.airlineId, airlines.id))
    .where(
      and(
        gte(flights.departureTime, dateRange.startDate),
        lte(flights.departureTime, dateRange.endDate)
      )
    )
    .groupBy(sql`DATE(${flights.departureTime})`, airlines.code, airlines.id)
    .orderBy(sql`DATE(${flights.departureTime})`);

  const processedRows = results.map(row => {
    const totalFlights = Number(row.totalFlights) || 0;
    const completedFlights = Number(row.completedFlights) || 0;
    const delayedFlights = Number(row.delayedFlights) || 0;
    const onTimeRate =
      totalFlights > 0
        ? ((totalFlights -
            delayedFlights -
            (Number(row.cancelledFlights) || 0)) /
            totalFlights) *
          100
        : 0;
    const completionRate =
      totalFlights > 0 ? (completedFlights / totalFlights) * 100 : 0;

    return {
      ...row,
      onTimeRate: Math.round(onTimeRate * 10) / 10,
      completionRate: Math.round(completionRate * 10) / 10,
    };
  });

  const headers = [
    "date",
    "airlineCode",
    "totalFlights",
    "scheduledFlights",
    "completedFlights",
    "delayedFlights",
    "cancelledFlights",
    "totalCapacity",
    "totalAvailable",
    "avgLoadFactor",
    "onTimeRate",
    "completionRate",
    "totalRevenue",
  ];

  const data = formatExportData(processedRows, format, headers, row => [
    row.date || "",
    row.airlineCode || "",
    String(row.totalFlights || 0),
    String(row.scheduledFlights || 0),
    String(row.completedFlights || 0),
    String(row.delayedFlights || 0),
    String(row.cancelledFlights || 0),
    String(row.totalCapacity || 0),
    String(row.totalAvailable || 0),
    String(Math.round((Number(row.avgLoadFactor) || 0) * 10) / 10),
    String(row.onTimeRate || 0),
    String(row.completionRate || 0),
    String(row.totalRevenue || 0),
  ]);

  return {
    data,
    recordCount: processedRows.length,
    fileSize: Buffer.byteLength(data, "utf-8"),
  };
}

// ============================================================================
// ETL Manifest
// ============================================================================

/**
 * Generate an ETL manifest JSON describing a set of exports.
 * Used by downstream ETL pipelines to discover and validate exported data.
 */
export function generateETLManifest(
  exportRecords: DataWarehouseExport[]
): ETLManifest {
  const completedExports = exportRecords.filter(
    e => e.status === "completed" && e.filePath && e.checksum
  );

  const totalRecords = completedExports.reduce(
    (sum, e) => sum + e.recordCount,
    0
  );
  const totalSize = completedExports.reduce((sum, e) => sum + e.fileSize, 0);

  return {
    version: "1.0.0",
    generatedAt: new Date().toISOString(),
    exports: completedExports.map(e => ({
      exportId: e.id,
      exportType: e.exportType,
      format: e.format,
      filePath: e.filePath ?? "",
      recordCount: e.recordCount,
      fileSize: e.fileSize,
      dateRangeStart: e.dateRangeStart.toISOString(),
      dateRangeEnd: e.dateRangeEnd.toISOString(),
      checksum: e.checksum ?? "",
    })),
    totalRecords,
    totalSize,
  };
}

// ============================================================================
// Export Job Management
// ============================================================================

/**
 * Create a new export job and execute it.
 */
/** Drizzle reports a driver failure as "Failed query: <sql>" and keeps the
 * server's own reason on `cause`. An operator reading the export row needs
 * that reason — the SQL alone says which query failed, not why, and on a
 * server version nobody has locally it is the only clue. The SQL carries `?`
 * placeholders, never bound values, so nothing personal is recorded. */
/** The same digest the export produced with MySQL's MD5(): the identifier is
 * a pseudonym for BI joins, so its value must not change with the server
 * version. Whether MD5 of a small integer is a strong pseudonym is a separate,
 * pre-existing question for the data owner; it is not decided here. */
function anonymizeUserId(id: number): string {
  return createHash("md5").update(String(id)).digest("hex");
}

function exportFailureMessage(error: unknown): string {
  if (!(error instanceof Error)) return "Export failed";
  // Drizzle's message is two lines: the statement with `?` placeholders, then
  // "params: <bound values>". Only the statement is kept. The values had been
  // stored verbatim, and for some exports they identify people.
  const [statement] = error.message.split("\n");
  const cause = (
    error as {
      cause?: { code?: string; sqlMessage?: string; message?: string };
    }
  ).cause;
  const reason = cause?.sqlMessage ?? cause?.message;
  const detail = [cause?.code, reason].filter(Boolean).join(": ");
  return (detail ? `${statement} — ${detail}` : statement).slice(0, 4000);
}

async function emitExportLineage(
  event: Parameters<typeof emitLineageEvent>[0]
): Promise<void> {
  try {
    await emitLineageEvent(event);
  } catch {
    // The lineage recorder normally reports its own failure. Even an unexpected
    // transport exception cannot own or invalidate a completed export artifact.
  }
}

export async function createExportJob(
  exportType: ExportType,
  dateRange: DateRange,
  format: ExportFormat,
  createdBy: number,
  incremental: boolean = false,
  lastExportTimestamp?: Date,
  requestKey?: string
): Promise<DataWarehouseExport> {
  validateIncrementalExport(exportType, incremental, lastExportTimestamp);
  const db = await warehouseDb();
  if (
    !Number.isFinite(dateRange.startDate.getTime()) ||
    !Number.isFinite(dateRange.endDate.getTime()) ||
    dateRange.startDate > dateRange.endDate
  )
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Invalid export date range",
    });
  const [created] = await db
    .insert(warehouseExports)
    .values({
      exportType,
      format,
      createdBy,
      requestKey,
      dateRangeStart: dateRange.startDate,
      dateRangeEnd: dateRange.endDate,
      status: "pending",
    })
    .onDuplicateKeyUpdate({ set: { id: sql`${warehouseExports.id}` } });
  const [exportRecord] = await db
    .select(exportColumns)
    .from(warehouseExports)
    .where(
      requestKey
        ? eq(warehouseExports.requestKey, requestKey)
        : eq(warehouseExports.id, created.insertId)
    )
    .limit(1);
  if (!exportRecord) throw new Error("Export job vanished after creation");
  if (
    exportRecord.createdBy !== createdBy ||
    exportRecord.exportType !== exportType ||
    exportRecord.format !== format
  )
    throw new TRPCError({
      code: "CONFLICT",
      message: "Export request key belongs to a different export",
    });
  if (exportRecord.status === "completed") return exportRecord;
  dateRange = {
    startDate: exportRecord.dateRangeStart,
    endDate: exportRecord.dateRangeEnd,
  };
  const attemptToken = randomUUID();
  const leaseDeadline = sql`TIMESTAMPADD(SECOND, ${EXPORT_ATTEMPT_LEASE_SECONDS}, CURRENT_TIMESTAMP(3))`;
  const [claimed] = await db
    .update(warehouseExports)
    .set({
      status: "processing",
      attemptToken,
      attemptLeaseUntil: leaseDeadline,
      errorMessage: null,
    })
    .where(
      and(
        eq(warehouseExports.id, exportRecord.id),
        eq(warehouseExports.status, exportRecord.status),
        // A pre-upgrade processing row has no fenced owner. It remains in
        // flight until operators have drained old writers and reconciled it.
        exportRecord.status === "processing"
          ? and(
              isNotNull(warehouseExports.attemptToken),
              isNotNull(warehouseExports.attemptLeaseUntil),
              lte(warehouseExports.attemptLeaseUntil, sql`CURRENT_TIMESTAMP(3)`)
            )
          : undefined
      )
    );
  if (claimed.affectedRows !== 1) {
    const current = await getExportJobById(exportRecord.id);
    if (!current) throw new Error("Export job vanished while claiming");
    return current;
  }
  const fence = and(
    eq(warehouseExports.id, exportRecord.id),
    eq(warehouseExports.status, "processing"),
    eq(warehouseExports.attemptToken, attemptToken),
    gt(warehouseExports.attemptLeaseUntil, sql`CURRENT_TIMESTAMP(3)`)
  );
  let renewing: Promise<unknown> | undefined;
  const renewal = setInterval(() => {
    if (renewing) return;
    // Failed renewal cannot authorize publication or resurrect an expired
    // claim. Every write independently checks this token and the DB clock.
    renewing = db
      .update(warehouseExports)
      .set({ attemptLeaseUntil: leaseDeadline })
      .where(fence)
      .catch(() => undefined)
      .finally(() => {
        renewing = undefined;
      });
  }, EXPORT_ATTEMPT_RENEWAL_MS);
  renewal.unref();
  // One lineage run per export row, so a retried export reports the same run
  // rather than appearing as a second, unrelated one.
  const runId = exportRunId(exportRecord.id);
  // Process the export
  try {
    // Lineage is best-effort observability; it does not own the artifact.
    await emitExportLineage({
      eventType: "START",
      runId,
      jobName: `warehouse-export.${exportType}`,
      inputs: EXPORT_INPUT_TABLES[exportType],
      runFacets: {
        dateRange: {
          _producer: LINEAGE_PRODUCER,
          _schemaURL: LINEAGE_SCHEMA_URL,
          startDate: dateRange.startDate.toISOString(),
          endDate: dateRange.endDate.toISOString(),
        },
      },
    });
    exportRecord.status = "processing";

    const options: ExportOptions = {
      dateRange,
      format,
      incremental,
      lastExportTimestamp,
    };

    let result: ExportResult;

    switch (exportType) {
      case "bookings":
        result = await exportBookingsData(options);
        break;
      case "flights":
        result = await exportFlightsData(options);
        break;
      case "revenue":
        result = await exportRevenueData(options);
        break;
      case "customers":
        result = await exportCustomerData(options);
        break;
      case "operational":
        result = await exportOperationalData(options);
        break;
      default:
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Unknown export type: ${exportType}`,
        });
    }

    const bytes = Buffer.byteLength(result.data, "utf8");
    if (bytes > MAX_EXPORT_BYTES)
      throw new Error("Export exceeds 8 MiB; select a smaller date range");
    const checksum = createHash("sha256")
      .update(result.data, "utf8")
      .digest("hex");
    const [published] = await db
      .update(warehouseExports)
      .set({
        content: result.data,
        checksum,
        filePath: `/api/data-warehouse/download/${exportRecord.id}`,
        recordCount: result.recordCount,
        fileSize: bytes,
        status: "completed",
        completedAt: sql`CURRENT_TIMESTAMP(3)`,
        attemptToken: null,
        attemptLeaseUntil: null,
      })
      .where(fence);
    if (published.affectedRows === 1)
      await emitExportLineage({
        eventType: "COMPLETE",
        runId,
        jobName: `warehouse-export.${exportType}`,
        outputs: [
          {
            namespace: LINEAGE_NAMESPACE,
            name: `warehouse_exports/${exportRecord.id}`,
            facets: {
              // The checksum is what makes the recorded output verifiable
              // against the bytes actually served.
              outputStatistics: {
                _producer: LINEAGE_PRODUCER,
                _schemaURL: LINEAGE_SCHEMA_URL,
                rowCount: result.recordCount,
                size: bytes,
              },
              checksum: {
                _producer: LINEAGE_PRODUCER,
                _schemaURL: LINEAGE_SCHEMA_URL,
                algorithm: "sha256",
                value: checksum,
              },
            },
          },
        ],
      });
  } catch (error) {
    const [failed] = await db
      .update(warehouseExports)
      .set({
        status: "failed",
        errorMessage: exportFailureMessage(error),
        attemptToken: null,
        attemptLeaseUntil: null,
      })
      .where(fence);
    if (failed.affectedRows === 1)
      await emitExportLineage({
        eventType: "FAIL",
        runId,
        jobName: `warehouse-export.${exportType}`,
        runFacets: {
          errorMessage: {
            _producer: LINEAGE_PRODUCER,
            _schemaURL: LINEAGE_SCHEMA_URL,
            message:
              error instanceof Error
                ? error.message.slice(0, 500)
                : "Export failed",
            programmingLanguage: "typescript",
          },
        },
      });
  } finally {
    clearInterval(renewal);
    await renewing;
  }
  const job = await getExportJobById(exportRecord.id);
  if (!job)
    throw new Error(`Export job ${exportRecord.id} vanished after creation`);
  return job;
}

/**
 * Get a list of export jobs with pagination.
 */
export async function getExportJobs(
  page = 1,
  limit = 20,
  exportType?: ExportType,
  status?: ExportStatus
) {
  const db = await warehouseDb();
  page = Math.max(1, Math.floor(page));
  limit = Math.min(100, Math.max(1, Math.floor(limit)));
  const filter = and(
    exportType ? eq(warehouseExports.exportType, exportType) : undefined,
    status ? eq(warehouseExports.status, status) : undefined
  );
  const [count] = await db
    .select({ total: sql<number>`count(*)` })
    .from(warehouseExports)
    .where(filter);
  const exports = await db
    .select(exportColumns)
    .from(warehouseExports)
    .where(filter)
    .orderBy(desc(warehouseExports.createdAt))
    .limit(limit)
    .offset((page - 1) * limit);
  return { exports, total: Number(count?.total ?? 0), page, limit };
}
export async function getExportJobById(
  id: number
): Promise<DataWarehouseExport | undefined> {
  const db = await warehouseDb();
  const [record] = await db
    .select(exportColumns)
    .from(warehouseExports)
    .where(eq(warehouseExports.id, id))
    .limit(1);
  return record;
}
export async function getExportDownloadUrl(id: number): Promise<string | null> {
  const record = await getExportJobById(id);
  return record?.status === "completed" && record.checksum
    ? record.filePath
    : null;
}
export async function readExportContent(id: number) {
  const db = await warehouseDb();
  const [record] = await db
    .select()
    .from(warehouseExports)
    .where(
      and(eq(warehouseExports.id, id), eq(warehouseExports.status, "completed"))
    )
    .limit(1);
  if (!record || record.content == null || !record.checksum)
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Export content unavailable",
    });
  if (
    createHash("sha256").update(record.content).digest("hex") !==
    record.checksum
  )
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "Export integrity check failed",
    });
  return {
    content: record.content,
    format: record.format,
    checksum: record.checksum,
  };
}

export async function createSchedule(input: {
  name: string;
  exportType: ExportType;
  frequency: ScheduleFrequency;
  format: ExportFormat;
  createdBy: number;
  config?: Record<string, unknown>;
}): Promise<DataWarehouseSchedule> {
  const db = await warehouseDb();
  const [created] = await db.insert(warehouseSchedules).values({
    ...input,
    config: input.config ?? {},
    nextRunAt: calculateNextRunAt(input.frequency),
  });
  const [schedule] = await db
    .select()
    .from(warehouseSchedules)
    .where(eq(warehouseSchedules.id, created.insertId))
    .limit(1);
  return schedule;
}
export async function getSchedules(
  activeOnly = false
): Promise<DataWarehouseSchedule[]> {
  const db = await warehouseDb();
  return db
    .select()
    .from(warehouseSchedules)
    .where(activeOnly ? eq(warehouseSchedules.isActive, true) : undefined)
    .orderBy(desc(warehouseSchedules.createdAt));
}
export async function updateSchedule(
  id: number,
  updates: Partial<
    Pick<
      DataWarehouseSchedule,
      "name" | "frequency" | "format" | "isActive" | "config"
    >
  >
) {
  const db = await warehouseDb();
  await db
    .update(warehouseSchedules)
    .set({
      ...updates,
      ...(updates.frequency
        ? { nextRunAt: calculateNextRunAt(updates.frequency) }
        : {}),
    })
    .where(eq(warehouseSchedules.id, id));
  const [schedule] = await db
    .select()
    .from(warehouseSchedules)
    .where(eq(warehouseSchedules.id, id))
    .limit(1);
  return schedule ?? null;
}
export async function deleteSchedule(id: number) {
  const db = await warehouseDb();
  const [result] = await db
    .delete(warehouseSchedules)
    .where(eq(warehouseSchedules.id, id));
  return result.affectedRows === 1;
}
export async function getETLPipelineStatus() {
  const db = await warehouseDb();
  const counts = await db
    .select({ status: warehouseExports.status, count: sql<number>`count(*)` })
    .from(warehouseExports)
    .groupBy(warehouseExports.status);
  const count = (status: ExportStatus) =>
    Number(counts.find(r => r.status === status)?.count ?? 0);
  const totalExports = counts.reduce((sum, row) => sum + Number(row.count), 0);
  const recent = await getExportJobs(1, 5, undefined, "failed");
  const [latest] = await db
    .select({ completedAt: warehouseExports.completedAt })
    .from(warehouseExports)
    .where(eq(warehouseExports.status, "completed"))
    .orderBy(desc(warehouseExports.completedAt))
    .limit(1);
  return {
    status: !totalExports
      ? ("unknown" as const)
      : count("failed") === totalExports
        ? ("down" as const)
        : count("failed") > 0
          ? ("degraded" as const)
          : ("healthy" as const),
    totalExports,
    completedExports: count("completed"),
    failedExports: count("failed"),
    processingExports: count("processing"),
    activeSchedules: (await getSchedules(true)).length,
    lastExportAt: latest?.completedAt?.toISOString() ?? null,
    recentFailures: recent.exports.map(e => ({
      id: e.id,
      exportType: e.exportType,
      errorMessage: e.errorMessage,
      createdAt: e.createdAt.toISOString(),
    })),
  };
}

/** Called by the durable scheduled-task coordinator; errors leave the due date retryable. */
export async function processScheduledExports() {
  const db = await warehouseDb();
  const { isAdmin } = await import("./rbac.service");
  const now = new Date();
  const failedSchedules: number[] = [];
  for (const schedule of await getSchedules(true)) {
    if (schedule.nextRunAt > now) continue;
    try {
      const [owner] = await db
        .select()
        .from(users)
        .where(eq(users.id, schedule.createdBy))
        .limit(1);
      if (!owner || !isAdmin(owner.role))
        throw new Error(
          `Export schedule ${schedule.id} requires an active administrator owner`
        );
      const startDate =
        schedule.lastRunAt ??
        new Date(
          now.getTime() -
            (schedule.frequency === "daily"
              ? 1
              : schedule.frequency === "weekly"
                ? 7
                : 31) *
              86400000
        );
      const result = await createExportJob(
        schedule.exportType,
        { startDate, endDate: now },
        schedule.format,
        schedule.createdBy,
        false,
        undefined,
        `schedule:${schedule.id}:${schedule.nextRunAt.toISOString()}`
      );
      if (result.status !== "completed")
        throw new Error(
          `Scheduled export ${schedule.id} failed: ${result.errorMessage}`
        );
      await db
        .update(warehouseSchedules)
        .set({
          lastRunAt: result.dateRangeEnd,
          nextRunAt: calculateNextRunAt(schedule.frequency),
        })
        .where(
          and(
            eq(warehouseSchedules.id, schedule.id),
            eq(warehouseSchedules.nextRunAt, schedule.nextRunAt)
          )
        );
    } catch {
      // One invalid owner or failed export must not starve later due schedules.
      // Keep failed due dates retryable and report only identifiers, never data.
      failedSchedules.push(schedule.id);
    }
  }
  if (failedSchedules.length)
    throw new Error(
      `Scheduled exports failed for schedule IDs: ${failedSchedules.join(", ")}`
    );
}

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Format data into the requested export format.
 */
function formatExportData<T>(
  rows: T[],
  format: ExportFormat,
  headers: string[],
  rowMapper: (row: T) => string[]
): string {
  switch (format) {
    case "csv":
      return formatCSV(rows, headers, rowMapper);
    case "json":
      return formatJSON(rows, headers, rowMapper);
    case "jsonl":
      return formatJSONLines(rows, headers, rowMapper);
    default:
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `Unsupported export format: ${format}`,
      });
  }
}

/**
 * Format rows as CSV.
 */
function formatCSV<T>(
  rows: T[],
  headers: string[],
  rowMapper: (row: T) => string[]
): string {
  const csvRows = rows.map(row => rowMapper(row).map(escapeCSV).join(","));
  return [headers.join(","), ...csvRows].join("\n");
}

/**
 * Format rows as JSON array.
 */
function formatJSON<T>(
  rows: T[],
  headers: string[],
  rowMapper: (row: T) => string[]
): string {
  const objects = rows.map(row => {
    const values = rowMapper(row);
    const obj: Record<string, string> = {};
    headers.forEach((header, idx) => {
      obj[header] = values[idx] ?? "";
    });
    return obj;
  });
  return JSON.stringify(objects, null, 2);
}

/**
 * Format rows as JSON Lines (one JSON object per line) for streaming/Parquet-like usage.
 */
function formatJSONLines<T>(
  rows: T[],
  headers: string[],
  rowMapper: (row: T) => string[]
): string {
  return rows
    .map(row => {
      const values = rowMapper(row);
      const obj: Record<string, string> = {};
      headers.forEach((header, idx) => {
        obj[header] = values[idx] ?? "";
      });
      return JSON.stringify(obj);
    })
    .join("\n");
}

/**
 * Calculate next run timestamp based on frequency.
 */
function calculateNextRunAt(frequency: ScheduleFrequency): Date {
  const now = new Date();
  switch (frequency) {
    case "daily":
      return new Date(now.getTime() + 24 * 60 * 60 * 1000);
    case "weekly":
      return new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
    case "monthly":
      return new Date(now.getFullYear(), now.getMonth() + 1, now.getDate());
    default:
      return new Date(now.getTime() + 24 * 60 * 60 * 1000);
  }
}

/**
 * Generate a simple checksum string for an export record.
 */
