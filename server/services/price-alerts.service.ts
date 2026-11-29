import { TRPCError } from "@trpc/server";
import { and, desc, eq, gte, isNull, lt, or, sql, inArray } from "drizzle-orm";
import { getDb } from "../db";
import {
  priceAlerts,
  flights,
  airports,
  notifications,
  outbox,
  users,
  type InsertPriceAlert,
} from "../../drizzle/schema";
import { sendNotificationEmail } from "./email.service";
import { recordEvent } from "./outbox.service";
import {
  PRICE_ALERT_TITLE,
  decidePriceAlertDelivery,
  formatPriceAlertMessage,
  type QuietHoursWindow,
} from "./price-alert-delivery";

/** Domain event recorded in the same transaction as every delivered alert.
 * The outbox is append-only and not user-editable, so it is the ledger for
 * the per-user cap; the notification inbox is not. */
export const PRICE_ALERT_DELIVERED_EVENT = "price_alert.delivered";

export interface CheckAlertsOptions {
  /** Injected clock for tests; production uses the current time. */
  now?: Date;
  dailyCap?: number;
  quietHours?: QuietHoursWindow;
}

/**
 * Create a new price alert
 */
export async function createAlert(params: {
  userId: number;
  originId: number;
  destinationId: number;
  targetPrice: number;
  cabinClass?: "economy" | "business";
}) {
  const db = await getDb();
  if (!db)
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Database not available",
    });

  try {
    const cabinClass = params.cabinClass || "economy";

    // Check if alert already exists for this route
    const [existing] = await db
      .select()
      .from(priceAlerts)
      .where(
        and(
          eq(priceAlerts.userId, params.userId),
          eq(priceAlerts.originId, params.originId),
          eq(priceAlerts.destinationId, params.destinationId),
          eq(priceAlerts.cabinClass, cabinClass)
        )
      )
      .limit(1);

    if (existing) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "You already have a price alert for this route",
      });
    }

    // Get current lowest price for the route
    const currentPrice = await getLowestPriceForRoute(
      params.originId,
      params.destinationId,
      cabinClass
    );

    const alertData: InsertPriceAlert = {
      userId: params.userId,
      originId: params.originId,
      destinationId: params.destinationId,
      targetPrice: params.targetPrice,
      currentPrice,
      cabinClass,
      isActive: true,
      lastChecked: new Date(),
    };

    const [result] = await db.insert(priceAlerts).values(alertData);

    return {
      id: result.insertId,
      ...alertData,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    console.error("[Price Alerts Service] Error creating alert:", error);
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Failed to create price alert",
    });
  }
}

/**
 * Get all alerts for a user
 */
export async function getUserAlerts(userId: number) {
  const db = await getDb();
  if (!db)
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Database not available",
    });

  try {
    const alerts = await db
      .select({
        alert: priceAlerts,
        origin: {
          id: airports.id,
          code: airports.code,
          name: airports.name,
          city: airports.city,
          country: airports.country,
        },
        destination: {
          id: sql<number>`dest.id`,
          code: sql<string>`dest.code`,
          name: sql<string>`dest.name`,
          city: sql<string>`dest.city`,
          country: sql<string>`dest.country`,
        },
      })
      .from(priceAlerts)
      .innerJoin(airports, eq(priceAlerts.originId, airports.id))
      .innerJoin(
        sql`airports as dest`,
        sql`${priceAlerts.destinationId} = dest.id`
      )
      .where(eq(priceAlerts.userId, userId))
      .orderBy(desc(priceAlerts.createdAt));

    return alerts;
  } catch (error) {
    console.error("[Price Alerts Service] Error getting user alerts:", error);
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Failed to get price alerts",
    });
  }
}

/**
 * Delete a price alert
 */
export async function deleteAlert(alertId: number, userId: number) {
  const db = await getDb();
  if (!db)
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Database not available",
    });

  try {
    // Verify ownership
    const [alert] = await db
      .select()
      .from(priceAlerts)
      .where(and(eq(priceAlerts.id, alertId), eq(priceAlerts.userId, userId)))
      .limit(1);

    if (!alert) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Price alert not found",
      });
    }

    await db.delete(priceAlerts).where(eq(priceAlerts.id, alertId));

    return { success: true };
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    console.error("[Price Alerts Service] Error deleting alert:", error);
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Failed to delete price alert",
    });
  }
}

/**
 * Toggle alert active status
 */
export async function toggleAlert(alertId: number, userId: number) {
  const db = await getDb();
  if (!db)
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Database not available",
    });

  try {
    // Verify ownership and get current state
    const [alert] = await db
      .select()
      .from(priceAlerts)
      .where(and(eq(priceAlerts.id, alertId), eq(priceAlerts.userId, userId)))
      .limit(1);

    if (!alert) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Price alert not found",
      });
    }

    await db
      .update(priceAlerts)
      .set({ isActive: !alert.isActive })
      .where(eq(priceAlerts.id, alertId));

    return { success: true, isActive: !alert.isActive };
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    console.error("[Price Alerts Service] Error toggling alert:", error);
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Failed to toggle price alert",
    });
  }
}

/**
 * Update alert target price
 */
export async function updateAlertPrice(
  alertId: number,
  userId: number,
  newTargetPrice: number
) {
  const db = await getDb();
  if (!db)
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Database not available",
    });

  try {
    // Verify ownership
    const [alert] = await db
      .select()
      .from(priceAlerts)
      .where(and(eq(priceAlerts.id, alertId), eq(priceAlerts.userId, userId)))
      .limit(1);

    if (!alert) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Price alert not found",
      });
    }

    await db
      .update(priceAlerts)
      .set({ targetPrice: newTargetPrice })
      .where(eq(priceAlerts.id, alertId));

    return { success: true };
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    console.error("[Price Alerts Service] Error updating alert price:", error);
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Failed to update price alert",
    });
  }
}

/**
 * Get lowest price for a route
 */
async function getLowestPriceForRoute(
  originId: number,
  destinationId: number,
  cabinClass: "economy" | "business"
): Promise<number | null> {
  const db = await getDb();
  if (!db) return null;

  try {
    const priceColumn =
      cabinClass === "business" ? flights.businessPrice : flights.economyPrice;

    const [result] = await db
      .select({
        minPrice: sql<number>`MIN(${priceColumn})`,
      })
      .from(flights)
      .where(
        and(
          eq(flights.originId, originId),
          eq(flights.destinationId, destinationId),
          inArray(flights.status, ["scheduled", "delayed"]),
          gte(flights.departureTime, new Date())
        )
      );

    return result?.minPrice || null;
  } catch (error) {
    console.error("[Price Alerts Service] Error getting lowest price:", error);
    return null;
  }
}

/**
 * Check all active alerts and update prices
 * This function should be called periodically (e.g., hourly cron job)
 */
export async function checkAlerts(options: CheckAlertsOptions = {}) {
  const db = await getDb();
  if (!db)
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Database not available",
    });

  try {
    // Get all active alerts
    const activeAlerts = await db
      .select()
      .from(priceAlerts)
      .where(eq(priceAlerts.isActive, true));

    const alertsTriggered: Array<{
      alertId: number;
      userId: number;
      originId: number;
      destinationId: number;
      targetPrice: number;
      currentPrice: number;
      previousPrice: number | null;
      observedAt: Date;
    }> = [];

    for (const alert of activeAlerts) {
      // Get current lowest price
      const currentPrice = await getLowestPriceForRoute(
        alert.originId,
        alert.destinationId,
        alert.cabinClass
      );

      if (currentPrice !== null) {
        const observedAt = new Date();
        // Update the current price and last checked time
        await db
          .update(priceAlerts)
          .set({
            currentPrice,
            lastChecked: observedAt,
          })
          .where(eq(priceAlerts.id, alert.id));

        // Check if price is at or below target
        // Only notify if not already notified in the last 24 hours
        const shouldNotify =
          currentPrice <= alert.targetPrice &&
          (!alert.notifiedAt ||
            observedAt.getTime() - alert.notifiedAt.getTime() >
              24 * 60 * 60 * 1000);

        if (shouldNotify) {
          alertsTriggered.push({
            alertId: alert.id,
            userId: alert.userId,
            originId: alert.originId,
            destinationId: alert.destinationId,
            targetPrice: alert.targetPrice,
            currentPrice,
            previousPrice: alert.currentPrice,
            observedAt,
          });
        }
      }
    }

    // Deliver each triggered alert under the delivery policy. One transaction
    // per alert: the user row is locked so concurrent runs (cron and the admin
    // mutation) serialise per user; the cap is counted from the durable outbox
    // ledger; the alert's notifiedAt is claimed conditionally; the notification
    // row and the ledger event commit together or not at all. A deferred alert
    // keeps notifiedAt unset so a later check delivers it.
    let deferredQuietHours = 0;
    let deferredDailyCap = 0;
    let alreadyDelivered = 0;
    const windowMs = 24 * 60 * 60 * 1000;
    for (const triggered of alertsTriggered) {
      try {
        const outcome = await db.transaction(async tx => {
          const [owner] = await tx
            .select({ id: users.id, email: users.email })
            .from(users)
            .where(eq(users.id, triggered.userId))
            .for("update");
          if (!owner) return { kind: "no_user" as const };
          const now = options.now ?? new Date();
          const since = new Date(now.getTime() - windowMs);
          const [ledger] = await tx
            .select({ total: sql<number>`count(*)`.mapWith(Number) })
            .from(outbox)
            .where(
              and(
                eq(outbox.aggregateType, "user"),
                eq(outbox.aggregateId, String(triggered.userId)),
                eq(outbox.eventType, PRICE_ALERT_DELIVERED_EVENT),
                gte(outbox.createdAt, since)
              )
            );
          const decision = decidePriceAlertDelivery({
            now,
            sentInLast24h: ledger?.total ?? 0,
            dailyCap: options.dailyCap,
            quietHours: options.quietHours,
          });
          if (decision !== "send") return { kind: decision };

          // Claim the alert's cooldown atomically; a concurrent run that
          // already stamped it gets no row and skips.
          const [claim] = await tx
            .update(priceAlerts)
            .set({ notifiedAt: now })
            .where(
              and(
                eq(priceAlerts.id, triggered.alertId),
                eq(priceAlerts.isActive, true),
                or(
                  isNull(priceAlerts.notifiedAt),
                  lt(priceAlerts.notifiedAt, since)
                )
              )
            );
          if (claim.affectedRows !== 1)
            return { kind: "already_delivered" as const };

          const [origin] = await tx
            .select({ code: airports.code, city: airports.city })
            .from(airports)
            .where(eq(airports.id, triggered.originId))
            .limit(1);
          const [dest] = await tx
            .select({ code: airports.code, city: airports.city })
            .from(airports)
            .where(eq(airports.id, triggered.destinationId))
            .limit(1);
          const routeStr = `${origin?.city || origin?.code || "Unknown"} → ${dest?.city || dest?.code || "Unknown"}`;
          const message = formatPriceAlertMessage({
            route: routeStr,
            observedPrice: triggered.currentPrice,
            previousPrice: triggered.previousPrice,
            targetPrice: triggered.targetPrice,
            observedAt: triggered.observedAt,
          });
          const [inserted] = await tx.insert(notifications).values({
            userId: triggered.userId,
            type: "promo",
            title: PRICE_ALERT_TITLE,
            message,
            data: JSON.stringify({
              link: "/price-alerts",
              alertId: triggered.alertId,
              observedAt: triggered.observedAt.toISOString(),
            }),
            isRead: false,
          });
          const notificationId = inserted.insertId;
          if (!notificationId) throw new Error("PRICE_ALERT_NOTIFICATION_ID");
          await recordEvent(tx, {
            aggregateType: "user",
            aggregateId: triggered.userId,
            eventType: PRICE_ALERT_DELIVERED_EVENT,
            tenantId: null,
            payload: {
              userId: triggered.userId,
              alertId: triggered.alertId,
              notificationId,
              observedPrice: triggered.currentPrice,
              observedAt: triggered.observedAt.toISOString(),
            },
          });
          return {
            kind: "sent" as const,
            email: owner.email,
            message,
            notificationId,
          };
        });

        if (outcome.kind === "deferred_quiet_hours") deferredQuietHours += 1;
        else if (outcome.kind === "deferred_daily_cap") deferredDailyCap += 1;
        else if (outcome.kind === "already_delivered") alreadyDelivered += 1;
        else if (outcome.kind === "sent" && outcome.email) {
          // Same best-effort email as createNotification, after the commit.
          try {
            await sendNotificationEmail(
              outcome.email,
              PRICE_ALERT_TITLE,
              outcome.message
            );
          } catch (emailError) {
            console.error(
              `[Price Alerts Service] Email failed for notification ${outcome.notificationId}:`,
              emailError
            );
          }
        }
      } catch (notifyError) {
        console.error(
          `[Price Alerts Service] Failed to deliver alert ${triggered.alertId}:`,
          notifyError
        );
      }
    }

    return {
      totalChecked: activeAlerts.length,
      alertsTriggered: alertsTriggered.length,
      deferredQuietHours,
      deferredDailyCap,
      alreadyDelivered,
      alerts: alertsTriggered.map(
        ({ observedAt: _observedAt, ...rest }) => rest
      ),
    };
  } catch (error) {
    console.error("[Price Alerts Service] Error checking alerts:", error);
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Failed to check price alerts",
    });
  }
}

/**
 * Get a single alert by ID
 */
export async function getAlertById(alertId: number, userId: number) {
  const db = await getDb();
  if (!db)
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Database not available",
    });

  try {
    const [alert] = await db
      .select({
        alert: priceAlerts,
        origin: {
          id: airports.id,
          code: airports.code,
          name: airports.name,
          city: airports.city,
          country: airports.country,
        },
        destination: {
          id: sql<number>`dest.id`,
          code: sql<string>`dest.code`,
          name: sql<string>`dest.name`,
          city: sql<string>`dest.city`,
          country: sql<string>`dest.country`,
        },
      })
      .from(priceAlerts)
      .innerJoin(airports, eq(priceAlerts.originId, airports.id))
      .innerJoin(
        sql`airports as dest`,
        sql`${priceAlerts.destinationId} = dest.id`
      )
      .where(and(eq(priceAlerts.id, alertId), eq(priceAlerts.userId, userId)))
      .limit(1);

    if (!alert) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Price alert not found",
      });
    }

    return alert;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    console.error("[Price Alerts Service] Error getting alert:", error);
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Failed to get price alert",
    });
  }
}
