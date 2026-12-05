import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import mysql, { type RowDataPacket } from "mysql2/promise";
import { drizzle } from "drizzle-orm/mysql2";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as schema from "../../drizzle/schema";
import {
  baseFinanceRows,
  coupon,
  financeFixtureTables,
  financeScope,
  fixtureInsert,
  fixtureTableDdl,
  october,
} from "./helpers/standard-finance-fixture";

const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("../db", () => ({ getDb: () => state.db }));
import { getFinanceStandardReport } from "../services/standard-reports-finance.service";
import { getCommercialStandardReport } from "../services/standard-reports-commercial.service";
import {
  authorizeStandardReport,
  renderStandardReport,
  runStandardReport,
} from "../services/standard-reports.service";

const allowed =
  process.env.AIS_DISPOSABLE_DATABASE === "true" &&
  process.env.NODE_ENV === "test" &&
  Boolean(process.env.DATABASE_URL);
(allowed ? describe : describe.skip)(
  "CAP-01 native source and coupon history closure",
  () => {
    let admin: mysql.Connection;
    let connection: mysql.Connection;
    let databaseName = "";
    const at = async (iso: string) =>
      connection.query("SET timestamp = ?", [Date.parse(iso) / 1000]);
    const insert = async (
      table: Parameters<typeof fixtureInsert>[0],
      values: Parameters<typeof fixtureInsert>[1]
    ) => {
      const row = fixtureInsert(table, values);
      await connection.execute(row.sql, row.params);
    };
    beforeAll(async () => {
      const url = new URL(process.env.DATABASE_URL!);
      const options = {
        host: url.hostname,
        port: Number(url.port || 3306),
        user: decodeURIComponent(url.username),
        password: decodeURIComponent(url.password),
        timezone: "Z",
      };
      admin = await mysql.createConnection(options);
      databaseName = `ais_cap01_${randomBytes(6).toString("hex")}`;
      await admin.query(`CREATE DATABASE ${databaseName}`);
      connection = await mysql.createConnection({
        ...options,
        database: databaseName,
      });
      await connection.query("SET SESSION time_zone = '+00:00'");
      for (const table of financeFixtureTables) {
        if (table !== schema.ticketCouponHistory)
          await connection.query(fixtureTableDdl(table, true));
      }
      await connection.query("ALTER TABLE ticket_coupons ADD PRIMARY KEY (id)");
      for (const [table, values] of baseFinanceRows)
        await insert(table, values);
      await insert(
        schema.ticketCoupons,
        coupon(910, { ticketNumber: "0010000000910", status: "O" })
      );
      for (const statement of readFileSync(
        "drizzle/0082_coupon_reporting_history.sql",
        "utf8"
      ).split("--> statement-breakpoint")) {
        if (statement.trim()) await connection.query(statement);
      }
      state.db = drizzle(connection, { schema, mode: "default" });
      await at("2026-10-01T10:00:00Z");
      await insert(
        schema.ticketCoupons,
        coupon(900, {
          ticketNumber: "0010000000900",
          status: "O",
          createdAt: "2026-10-01 10:00:00",
        })
      );
      for (const [day, status] of [
        [3, "C"],
        [4, "S"],
        [5, "V"],
        [6, "R"],
      ] as const) {
        await at(`2026-10-0${day}T12:00:00Z`);
        await connection.query(
          "UPDATE ticket_coupons SET status=? WHERE id=900",
          [status]
        );
      }
    }, 60000);
    afterAll(async () => {
      state.db = null;
      if (connection) await connection.end();
      if (admin) {
        try {
          if (databaseName) await admin.query(`DROP DATABASE ${databaseName}`);
        } finally {
          await admin.end();
        }
      }
    });

    it("captures every local state including suspension, with stable event ordering", async () => {
      const [rows] = await connection.query<RowDataPacket[]>(
        "SELECT eventKind, previousStatus, status FROM ticket_coupon_history WHERE couponId=900 ORDER BY observedAt,id"
      );
      expect(
        rows.map(row => [row.eventKind, row.previousStatus, row.status])
      ).toEqual([
        ["created", null, "O"],
        ["transition", "O", "C"],
        ["transition", "C", "S"],
        ["transition", "S", "V"],
        ["transition", "V", "R"],
      ]);
    });
    it("rolls observations back with their transaction and ignores unchanged writes", async () => {
      await connection.beginTransaction();
      await connection.query(
        "UPDATE ticket_coupons SET status='E' WHERE id=900"
      );
      await connection.rollback();
      await connection.query(
        "UPDATE ticket_coupons SET status='R' WHERE id=900"
      );
      const [rows] = await connection.query<RowDataPacket[]>(
        "SELECT COUNT(*) AS n FROM ticket_coupon_history WHERE couponId=900"
      );
      expect(rows[0].n).toBe(5);
    });
    it("reconstructs status at the UTC cutoff rather than returning the current refund state", async () => {
      const result = await getFinanceStandardReport(
        94,
        { ...october, ticketNumber: "0010000000900", asOf: "2026-10-02" },
        financeScope
      );
      expect(result!.rows).toHaveLength(1);
      expect(result!.rows[0]).toMatchObject({
        status: "O",
        currentStatus: "R",
        historyState: "observed",
        historyObservedAt: "2026-10-01T10:00:00.000Z",
      });
      const suspended = await getFinanceStandardReport(
        94,
        { ...october, asOf: "2026-10-04", status: "S" },
        financeScope
      );
      expect(suspended!.rows.map(row => row.couponId)).toEqual([900]);
    });
    it("does not fabricate history for pre-migration coupons", async () => {
      const result = await getFinanceStandardReport(
        94,
        { ...october, ticketNumber: "0010000000001", asOf: "2026-10-09" },
        financeScope
      );
      expect(result!.rows.find(row => row.couponId === 100)).toMatchObject({
        status: null,
        historyState: "unknown_before_capture",
        historyObservedAt: null,
      });
    });
    it("keeps a void transition after later refund and outbox pruning without duplicate receipts", async () => {
      await connection.query("DELETE FROM outbox");
      const result = await getFinanceStandardReport(96, october, financeScope);
      expect(result!.rows.filter(row => row.couponId === 900)).toHaveLength(1);
      expect(result!.rows.find(row => row.couponId === 900)).toMatchObject({
        voidStatus: "V",
        previousStatus: "S",
        voidedAt: "2026-10-05T12:00:00.000Z",
        historySource: "ticket_coupon_history",
      });
    });
    it("deduplicates the first captured void against a real second-precision outbox timestamp", async () => {
      try {
        // Coupon 910 predates activation, so its V transition is its first
        // retained observation. CURRENT_TIMESTAMP mirrors the outbox default.
        await at("2026-10-07T12:00:00.123Z");
        await connection.query(
          "UPDATE ticket_coupons SET status='V' WHERE id=910"
        );
        const payload = JSON.stringify({
          bookingId: 1,
          localCouponTransitions: [
            {
              couponId: 910,
              passengerId: 1,
              flightId: 1,
              couponNumber: 1,
              previousStatus: "O",
              status: "V",
            },
          ],
        });
        await insert(schema.outbox, {
          id: 710,
          tenantId: 101,
          eventId: "synthetic-prior-second-void",
          eventType: "booking.cancelled",
          createdAt: "2026-10-07 11:59:59",
          payload,
        });
        await connection.execute(
          "INSERT INTO outbox (id,tenantId,eventId,eventType,payload,createdAt) VALUES (711,101,'synthetic-same-second-void','booking.cancelled',?,CURRENT_TIMESTAMP)",
          [payload]
        );
        const [times] = await connection.query<RowDataPacket[]>(
          "SELECT h.observedAt, o.createdAt FROM ticket_coupon_history h JOIN outbox o ON o.id=711 WHERE h.couponId=910"
        );
        expect(times).toHaveLength(1);
        expect(times[0].observedAt.toISOString()).toBe(
          "2026-10-07T12:00:00.123Z"
        );
        expect(times[0].createdAt.toISOString()).toBe(
          "2026-10-07T12:00:00.000Z"
        );
        const report = await getFinanceStandardReport(
          96,
          { ...october, ticketNumber: "0010000000910" },
          financeScope
        );
        expect(report!.rows.map(row => row.historySource)).toEqual([
          "outbox_legacy",
          "ticket_coupon_history",
        ]);
        expect(report!.rows[0].voidEventId).toBe("synthetic-prior-second-void");
      } finally {
        await connection.query("DELETE FROM outbox WHERE id IN (710,711)");
        await connection.query("DELETE FROM ticket_coupons WHERE id=910");
      }
    });
    it("connects source events to coupon detail and PNR history", async () => {
      const detail = await getFinanceStandardReport(
        90,
        { ticketNumber: "0010000000900", couponNumber: 1 },
        financeScope
      );
      expect(
        detail!.rows.filter(row => row.recordType === "coupon_state_event")
      ).toHaveLength(5);
      const timeline = await getCommercialStandardReport(
        60,
        { bookingReference: "REF001" },
        financeScope
      );
      expect(
        timeline!.rows.filter(row => row.source === "ticket_coupon_history")
      ).toHaveLength(5);
    });
    it("rejects direct history rewriting and deletion, while parent erasure still cascades", async () => {
      await expect(
        connection.query(
          "UPDATE ticket_coupon_history SET status='O' WHERE couponId=900"
        )
      ).rejects.toThrow(/cannot be rewritten/);
      await expect(
        connection.query("DELETE FROM ticket_coupon_history WHERE couponId=900")
      ).rejects.toThrow(/retained with its parent/);
      await insert(
        schema.ticketCoupons,
        coupon(901, { ticketNumber: "0010000000901", status: "O" })
      );
      await connection.query("DELETE FROM ticket_coupons WHERE id=901");
      const [rows] = await connection.query<RowDataPacket[]>(
        "SELECT COUNT(*) AS n FROM ticket_coupon_history WHERE couponId=901"
      );
      expect(rows[0].n).toBe(0);
    });
    it("enforces tenant and passenger ownership even in global report reads", async () => {
      await insert(schema.passengers, {
        id: 990,
        bookingId: 2,
        tenantId: 202,
        firstName: "FOREIGN",
        lastName: "SOURCE",
      });
      await insert(
        schema.ticketCoupons,
        coupon(902, {
          bookingId: 1,
          passengerId: 990,
          ticketNumber: "0010000000902",
          status: "O",
        })
      );
      const own = await getFinanceStandardReport(
        94,
        { ...october, asOf: "2026-10-09" },
        financeScope
      );
      const global = await getFinanceStandardReport(
        94,
        { ...october, asOf: "2026-10-09" },
        { userId: 9001 }
      );
      expect(own!.rows.some(row => row.couponId === 902)).toBe(false);
      expect(global!.rows.some(row => row.couponId === 902)).toBe(false);
      expect(() =>
        authorizeStandardReport({ id: 2, role: "ops", tenantId: 101 }, 101, 94)
      ).toThrow();
    });
    it("uses the exact purchase component on native MySQL and all three export formats", async () => {
      await insert(schema.ancillaryServices, {
        id: 81,
        code: '=UNTRUSTED("value")',
        name: "<script>not executable</script>",
        category: "baggage",
        currency: "USD",
      });
      await insert(schema.bookingAncillaries, {
        id: 81,
        bookingId: 1,
        ancillaryServiceId: 81,
        quantity: 1,
        unitPrice: 1200,
        totalPrice: 1200,
        fundedAt: "2026-10-03 10:00:00",
        createdAt: "2026-10-02 10:00:00",
        status: "active",
      });
      await insert(schema.bookingFareComponents, {
        id: 981,
        bookingId: 1,
        tenantId: 101,
        flightId: 1,
        componentType: "ancillary",
        source: "ancillary_catalog",
        sourceReference: "81",
        amount: 1200,
        currency: "SAR",
        createdAt: "2026-10-02 10:00:00",
      });
      const report = await runStandardReport(
        { reportId: 63, filters: october },
        financeScope
      );
      expect(report.rows.find(row => row.purchaseId === 81)).toMatchObject({
        saleCurrency: "SAR",
        sourceComponentId: 981,
        valueSourceState: "matched",
      });
      const baggage = await getFinanceStandardReport(71, october, financeScope);
      expect(baggage!.rows.find(row => row.itemId === 81)).toMatchObject({
        currency: "SAR",
        sourceComponentId: 981,
        valueSourceState: "matched",
      });
      for (const format of ["csv", "html", "xml"] as const) {
        const exported = renderStandardReport(report, format);
        expect(exported.content).toContain("SAR");
        expect(exported.content).toContain("981");
        if (format !== "csv")
          expect(exported.content).not.toContain(
            "<script>not executable</script>"
          );
        else expect(exported.content).toContain("'=UNTRUSTED");
      }
    });

    it("uses the complete UTC cutoff day and recorded flight, including equal-time transitions", async () => {
      await at("2026-10-02T23:59:59.999Z");
      await insert(
        schema.ticketCoupons,
        coupon(903, {
          ticketNumber: "0010000000903",
          status: "O",
          createdAt: "2026-10-02 23:59:59",
        })
      );
      await at("2026-10-03T00:00:00Z");
      await connection.query(
        "UPDATE ticket_coupons SET flightId=2, status='C' WHERE id=903"
      );
      await connection.query(
        "UPDATE ticket_coupons SET status='S' WHERE id=903"
      );
      const before = await runStandardReport(
        {
          reportId: 94,
          filters: {
            ...october,
            asOf: "2026-10-02",
            ticketNumber: "0010000000903",
            flightId: 1,
            origin: "jed",
          },
        },
        financeScope
      );
      expect(before.rows).toHaveLength(1);
      expect(before.rows[0]).toMatchObject({
        status: "O",
        currentStatus: "S",
        flightId: 1,
        currentFlightId: 2,
        historyObservedAt: "2026-10-02T23:59:59.999Z",
      });
      const after = await getFinanceStandardReport(
        94,
        {
          ...october,
          asOf: "2026-10-03",
          ticketNumber: "0010000000903",
          flightId: 2,
          status: "S",
          origin: "Riyadh",
        },
        financeScope
      );
      expect(after!.rows).toHaveLength(1);
      expect(after!.rows[0]).toMatchObject({
        status: "S",
        flightId: 2,
        origin: "RUH",
      });
      expect(renderStandardReport(before, "xml").content).toContain(
        "2026-10-02"
      );
    });

    it("keeps old states and sectors unknown and refuses invalid or future cutoffs", async () => {
      const unknown = await getFinanceStandardReport(
        94,
        { ...october, ticketNumber: "0010000000001", asOf: "2026-10-09" },
        financeScope
      );
      expect(unknown!.rows[0]).toMatchObject({
        status: null,
        flightId: null,
        origin: null,
        historyState: "unknown_before_capture",
      });
      const filtered = await getFinanceStandardReport(
        94,
        {
          ...october,
          ticketNumber: "0010000000001",
          asOf: "2026-10-09",
          flightId: 1,
        },
        financeScope
      );
      expect(filtered!.rows).toEqual([]);
      for (const asOf of ["2026-02-30", "2999-01-01", "2026-10-01T00:00:00Z"]) {
        await expect(
          getFinanceStandardReport(94, { ...october, asOf }, financeScope)
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      }
    });

    it("deduplicates post-capture outbox events and preserves older retained receipts", async () => {
      await insert(schema.outbox, {
        id: 700,
        tenantId: 101,
        eventId: "synthetic-duplicate-void",
        eventType: "booking.cancelled",
        createdAt: "2026-10-05 12:00:00",
        payload: JSON.stringify({
          bookingId: 1,
          localCouponTransitions: [
            {
              couponId: 900,
              passengerId: 1,
              flightId: 1,
              couponNumber: 1,
              previousStatus: "S",
              status: "V",
            },
          ],
        }),
      });
      await insert(schema.outbox, {
        id: 701,
        tenantId: 101,
        eventId: "synthetic-legacy-void",
        eventType: "booking.cancelled",
        createdAt: "2026-10-07 12:00:00",
        payload: JSON.stringify({
          bookingId: 1,
          localCouponTransitions: [
            {
              couponId: 100,
              passengerId: 1,
              flightId: 1,
              couponNumber: 1,
              previousStatus: "O",
              status: "V",
            },
          ],
        }),
      });
      const result = await getFinanceStandardReport(96, october, financeScope);
      expect(result!.rows.filter(row => row.couponId === 900)).toHaveLength(1);
      expect(result!.rows.find(row => row.couponId === 100)).toMatchObject({
        historySource: "outbox_legacy",
        voidEventId: "synthetic-legacy-void",
      });
    });

    it("uses event sequence when database statement timestamps arrive out of order", async () => {
      await at("2026-10-04T12:00:00Z");
      await insert(
        schema.ticketCoupons,
        coupon(904, {
          ticketNumber: "0010000000904",
          status: "O",
          createdAt: "2026-10-01 12:00:00",
        })
      );
      await at("2026-10-03T12:00:00Z");
      await connection.query(
        "UPDATE ticket_coupons SET status='S' WHERE id=904"
      );
      const result = await getFinanceStandardReport(
        94,
        { ...october, ticketNumber: "0010000000904", asOf: "2026-10-05" },
        financeScope
      );
      expect(result!.rows[0]).toMatchObject({
        status: "S",
        currentStatus: "S",
        historyObservedAt: "2026-10-03T12:00:00.000Z",
      });
      expect(result!.notes.join(" ")).toContain("not transaction commit times");
    });

    it("rolls parent erasure and history cleanup back together", async () => {
      await connection.beginTransaction();
      await connection.query("DELETE FROM ticket_coupons WHERE id=900");
      const [deleted] = await connection.query<RowDataPacket[]>(
        "SELECT COUNT(*) AS n FROM ticket_coupon_history WHERE couponId=900"
      );
      expect(deleted[0].n).toBe(0);
      await connection.rollback();
      const [restored] = await connection.query<RowDataPacket[]>(
        "SELECT COUNT(*) AS n FROM ticket_coupon_history WHERE couponId=900"
      );
      expect(restored[0].n).toBe(5);
    });

    it("refuses oversized purchase-source sets rather than silently truncating provenance", async () => {
      const values = Array.from({ length: 10001 }, (_, i) => [
        10000 + i,
        1,
        101,
        1,
        "ancillary",
        "ancillary_catalog",
        "81",
        1200,
        "SAR",
      ]);
      await connection.query(
        "INSERT INTO booking_fare_components (id, bookingId, tenantId, flightId, componentType, source, sourceReference, amount, currency) VALUES ?",
        [values]
      );
      await expect(
        getCommercialStandardReport(63, october, financeScope)
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    });
  }
);
