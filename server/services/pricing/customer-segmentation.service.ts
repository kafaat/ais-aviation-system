/**
 * Customer Segmentation Service
 *
 * Segments customers based on behavior patterns for personalized pricing:
 * - Booking frequency and recency (RFM analysis)
 * - Price sensitivity detection
 * - Travel pattern analysis
 * - Loyalty tier integration
 * - Corporate vs leisure classification
 *
 * @module services/pricing/customer-segmentation.service
 */

import { createHash } from "node:crypto";
import { getDb } from "../../db";
import {
  bookings,
  users,
  customerSegments,
  customerSegmentAssignments,
  flights,
} from "../../../drizzle/schema";
import { eq, and, desc, asc, gt, lte, notInArray, sql } from "drizzle-orm";
import { cacheService } from "../cache.service";

// ============================================================================
// Types
// ============================================================================

export interface CustomerProfile {
  userId: number;
  segments: SegmentAssignment[];
  metrics: CustomerMetrics;
  pricingAdjustment: number; // Final multiplier for this customer
}

export interface SegmentAssignment {
  segmentId: number;
  segmentName: string;
  segmentType: string;
  score: number;
  priceMultiplier: number;
}

export interface CustomerMetrics {
  // Recency
  daysSinceLastBooking: number;
  lastBookingDate: Date | null;

  // Frequency
  totalBookings: number;
  bookingsLast90Days: number;
  bookingsLast365Days: number;
  avgBookingsPerMonth: number;

  // Monetary
  totalSpending: number; // SAR cents
  avgBookingValue: number;
  maxBookingValue: number;

  // Behavior
  avgLeadTimeDays: number; // How far in advance they book
  preferredCabinClass: "economy" | "business" | "mixed";
  cancellationRate: number;
  ancillaryPurchaseRate: number;

  // Price sensitivity
  priceSensitivityScore: number; // 0 (insensitive) to 1 (very sensitive)
  avgPriceLevel: number; // average of prices paid vs base prices
}

export interface RFMScores {
  recency: number; // 1-5
  frequency: number; // 1-5
  monetary: number; // 1-5
  totalScore: number; // 3-15
}

// ============================================================================
// Constants
// ============================================================================

const PROFILE_CACHE_TTL = 30 * 60; // 30 minutes
const BULK_PAGE_SIZE = 100;
const BULK_CONCURRENCY = 5;
const MAX_RULE_SNAPSHOT_ATTEMPTS = 3;

type SegmentationDb = NonNullable<Awaited<ReturnType<typeof getDb>>>;
type SegmentRule = Pick<
  typeof customerSegments.$inferSelect,
  "id" | "name" | "segmentType" | "maxDiscount" | "priorityAccess"
> & {
  criteria: Record<string, unknown>;
  priceMultiplier: number;
};

interface SegmentRuleSnapshot {
  rules: SegmentRule[];
  digest: string;
}

class SegmentRulesChanged extends Error {
  constructor(readonly snapshot: SegmentRuleSnapshot) {
    super("Customer segment definitions changed during calculation");
  }
}

// MySQL ER_LOCK_NOWAIT: the customer row is locked by another transaction.
const ER_LOCK_NOWAIT = 3572;
function isCustomerRowBusy(error: unknown): boolean {
  for (let current = error; current;) {
    const { errno, code, cause } = current as {
      errno?: number;
      code?: string;
      cause?: unknown;
    };
    if (errno === ER_LOCK_NOWAIT || code === "ER_LOCK_NOWAIT") return true;
    current = cause;
  }
  return false;
}

// RFM thresholds
const RECENCY_THRESHOLDS = [7, 30, 90, 180]; // days
const FREQUENCY_THRESHOLDS = [1, 3, 6, 12]; // bookings per year
const MONETARY_THRESHOLDS = [50000, 150000, 400000, 1000000]; // SAR cents

// ============================================================================
// Main Service
// ============================================================================

/**
 * Get customer profile with segment assignments and pricing adjustment
 */
export async function getCustomerProfile(
  userId: number
): Promise<CustomerProfile> {
  const db = await getDb();
  if (!db) {
    // An outage fallback must not hide restored rules for the profile TTL.
    return {
      userId,
      segments: [],
      metrics: getDefaultMetrics(),
      pricingAdjustment: 1,
    };
  }

  return getCustomerProfileWithRules(userId, db, await loadSegmentRules(db));
}

async function getCustomerProfileWithRules(
  userId: number,
  db: SegmentationDb,
  initialSnapshot: SegmentRuleSnapshot,
  bulkAffectedSegments?: Set<number>
): Promise<CustomerProfile> {
  let snapshot = initialSnapshot;
  for (let attempt = 0; attempt < MAX_RULE_SNAPSHOT_ATTEMPTS; attempt++) {
    const cacheKey = `customer_profile:${userId}:rules:${snapshot.digest}`;
    const cached = await cacheService.get<CustomerProfile>(cacheKey);
    const metrics =
      cached?.metrics ?? (await calculateCustomerMetrics(userId, db));
    const rfm = calculateRFMScores(metrics);
    const segments = assignSegments(metrics, rfm, snapshot.rules);

    let affectedSegments: number[] | null;
    try {
      // Cache entries save the expensive history read, not the durable
      // membership check. A cached profile must not hide a failed/stale write.
      affectedSegments = await persistAssignments(
        userId,
        db,
        snapshot,
        segments,
        metrics,
        rfm
      );
    } catch (error) {
      if (isCustomerRowBusy(error) && !bulkAffectedSegments) {
        // Pricing can run inside a caller's transaction that already holds
        // this customer's row lock (for example a booking modification
        // quote). Persisting membership on a second connection would wait on
        // that caller until the lock wait timeout. Price with the computed
        // segments now; the next profile request or bulk pass persists the
        // membership. The bulk pass itself rethrows, so its report counts
        // the busy customer as an error rather than as processed.
        affectedSegments = null;
      } else {
        if (!(error instanceof SegmentRulesChanged)) throw error;
        snapshot = error.snapshot;
        continue;
      }
    }

    if (affectedSegments === null) {
      // Not persisted: neither recount nor cache, so the next request retries.
    } else if (bulkAffectedSegments) {
      for (const id of affectedSegments) bulkAffectedSegments.add(id);
    } else {
      await updateMemberCounts(db, affectedSegments);
    }

    const profile: CustomerProfile = {
      userId,
      segments,
      metrics,
      pricingAdjustment: calculatePricingAdjustment(segments, metrics),
    };

    if (!cached && affectedSegments !== null)
      await cacheService.set(cacheKey, profile, PROFILE_CACHE_TTL);
    return profile;
  }
  throw new Error(
    "Customer segment definitions kept changing; retry the request"
  );
}

function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (value !== null && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(object)
        .sort()
        .map(key => [key, canonicalizeJson(object[key])])
    );
  }
  return value;
}

async function loadSegmentRules(
  db: Pick<SegmentationDb, "query" | "select">,
  lockDefinitions = false
): Promise<SegmentRuleSnapshot> {
  const segments = lockDefinitions
    ? await db
        .select()
        .from(customerSegments)
        .where(eq(customerSegments.isActive, true))
        .orderBy(asc(customerSegments.id))
        .for("share")
    : (await db.query.customerSegments?.findMany({
        where: eq(customerSegments.isActive, true),
      })) || [];

  // Hash authoritative rule content, not updatedAt/memberCount: assigning a
  // customer updates those bookkeeping fields without changing the rules.
  // Keep the detached rules used for the digest throughout this calculation.
  const rules = segments
    .map(segment => ({
      id: segment.id,
      name: segment.name,
      segmentType: segment.segmentType,
      criteria: JSON.parse(segment.criteria) as Record<string, unknown>,
      priceMultiplier: parseFloat(segment.priceMultiplier || "1"),
      maxDiscount: segment.maxDiscount,
      priorityAccess: segment.priorityAccess,
    }))
    .sort((a, b) => a.id - b.id);

  const digest = createHash("sha256")
    .update(JSON.stringify(canonicalizeJson(rules)))
    .digest("hex");
  return { rules, digest };
}

/**
 * Get pricing multiplier for a specific user
 */
export async function getUserPricingMultiplier(
  userId: number
): Promise<number> {
  const profile = await getCustomerProfile(userId);
  return profile.pricingAdjustment;
}

/**
 * Run segmentation for all active users
 */
export async function runBulkSegmentation(): Promise<{
  processed: number;
  segmented: number;
  errors: number;
}> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  let processed = 0;
  let segmented = 0;
  let errors = 0;

  // Fix the upper boundary so a continuous stream of new users cannot keep
  // this pass running indefinitely. Sparse IDs and deletions do not skip rows.
  const [lastUser] = await db
    .select({ id: users.id })
    .from(users)
    .orderBy(desc(users.id))
    .limit(1);
  if (!lastUser) return { processed, segmented, errors };

  // Share an initial snapshot, then revalidate under each short customer
  // transaction. Correctness requires these reads when rules can change live.
  const snapshot = await loadSegmentRules(db);
  const affectedSegments = new Set(snapshot.rules.map(rule => rule.id));
  let afterUserId = 0;

  while (afterUserId < lastUser.id) {
    const page = await db
      .select({ id: users.id })
      .from(users)
      .where(and(gt(users.id, afterUserId), lte(users.id, lastUser.id)))
      .orderBy(asc(users.id))
      .limit(BULK_PAGE_SIZE);
    if (page.length === 0) break;

    for (let offset = 0; offset < page.length; offset += BULK_CONCURRENCY) {
      await Promise.all(
        page.slice(offset, offset + BULK_CONCURRENCY).map(async user => {
          try {
            const profile = await getCustomerProfileWithRules(
              user.id,
              db,
              snapshot,
              affectedSegments
            );
            if (profile.segments.length > 0) segmented++;
            processed++;
          } catch {
            errors++;
          }
        })
      );
    }

    afterUserId = page[page.length - 1].id;
  }

  // Recount after the bounded workers finish; per-customer recounts can race
  // and overwrite a newer count while multiplying queries by the user count.
  await updateMemberCounts(db, [...affectedSegments]);
  return { processed, segmented, errors };
}

/**
 * Create or update a customer segment definition
 */
export async function upsertSegment(data: {
  id?: number;
  name: string;
  nameAr?: string;
  description?: string;
  segmentType: (typeof customerSegments.$inferSelect)["segmentType"];
  criteria: Record<string, unknown>;
  priceMultiplier: number;
  maxDiscount: number;
}): Promise<number> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  if (data.id) {
    await db
      .update(customerSegments)
      .set({
        name: data.name,
        nameAr: data.nameAr,
        description: data.description,
        segmentType: data.segmentType,
        criteria: JSON.stringify(data.criteria),
        priceMultiplier: data.priceMultiplier.toString(),
        maxDiscount: data.maxDiscount.toString(),
      })
      .where(eq(customerSegments.id, data.id));
    return data.id;
  }

  const [result] = await db.insert(customerSegments).values({
    name: data.name,
    nameAr: data.nameAr,
    description: data.description,
    segmentType: data.segmentType,
    criteria: JSON.stringify(data.criteria),
    priceMultiplier: data.priceMultiplier.toString(),
    maxDiscount: data.maxDiscount.toString(),
  });

  return result.insertId;
}

/**
 * Get all segment definitions
 */
export async function getSegments(): Promise<
  (typeof customerSegments.$inferSelect)[]
> {
  const db = await getDb();
  if (!db) return [];

  return (
    (await db.query.customerSegments?.findMany({
      where: eq(customerSegments.isActive, true),
      orderBy: [desc(customerSegments.memberCount)],
    })) || []
  );
}

// ============================================================================
// Customer Metrics Calculation
// ============================================================================

async function calculateCustomerMetrics(
  userId: number,
  db: SegmentationDb
): Promise<CustomerMetrics> {
  const now = new Date();
  const days90Ago = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000);
  const days365Ago = new Date(now.getTime() - 365 * 24 * 60 * 60 * 1000);

  // Get all user bookings
  const userBookings = await db
    .select({
      id: bookings.id,
      totalAmount: bookings.totalAmount,
      cabinClass: bookings.cabinClass,
      status: bookings.status,
      createdAt: bookings.createdAt,
      departureTime: flights.departureTime,
    })
    .from(bookings)
    .leftJoin(flights, eq(flights.id, bookings.flightId))
    .where(eq(bookings.userId, userId))
    .orderBy(desc(bookings.createdAt));

  if (userBookings.length === 0) {
    return getDefaultMetrics();
  }

  // Recency
  const lastBooking = userBookings[0];
  const daysSinceLastBooking = Math.floor(
    (now.getTime() - lastBooking.createdAt.getTime()) / (1000 * 60 * 60 * 24)
  );

  // Frequency
  const totalBookings = userBookings.length;
  const bookingsLast90Days = userBookings.filter(
    b => b.createdAt >= days90Ago
  ).length;
  const bookingsLast365Days = userBookings.filter(
    b => b.createdAt >= days365Ago
  ).length;

  const oldestBooking = userBookings[userBookings.length - 1];
  const monthsActive = Math.max(
    1,
    Math.floor(
      (now.getTime() - oldestBooking.createdAt.getTime()) /
        (1000 * 60 * 60 * 24 * 30)
    )
  );
  const avgBookingsPerMonth = totalBookings / monthsActive;

  // Monetary
  const confirmedBookings = userBookings.filter(b => b.status !== "cancelled");
  const totalSpending = confirmedBookings.reduce(
    (sum, b) => sum + (b.totalAmount || 0),
    0
  );
  const avgBookingValue =
    confirmedBookings.length > 0 ? totalSpending / confirmedBookings.length : 0;
  const maxBookingValue = Math.max(
    ...confirmedBookings.map(b => b.totalAmount || 0),
    0
  );

  // Behavior
  const leadTimes = userBookings
    .filter(b => b.departureTime)
    .map(b => {
      const dep = b.departureTime as Date;
      return Math.floor(
        (dep.getTime() - b.createdAt.getTime()) / (1000 * 60 * 60 * 24)
      );
    });
  const avgLeadTimeDays =
    leadTimes.length > 0
      ? leadTimes.reduce((a, b) => a + b, 0) / leadTimes.length
      : 14;

  const economyCount = userBookings.filter(
    b => b.cabinClass === "economy"
  ).length;
  const businessCount = userBookings.filter(
    b => b.cabinClass === "business"
  ).length;
  const preferredCabinClass =
    businessCount > economyCount
      ? "business"
      : economyCount > businessCount
        ? "economy"
        : ("mixed" as const);

  const cancelledCount = userBookings.filter(
    b => b.status === "cancelled"
  ).length;
  const cancellationRate =
    totalBookings > 0 ? cancelledCount / totalBookings : 0;

  // Price sensitivity (based on booking at different price levels)
  const priceSensitivityScore = calculatePriceSensitivity(userBookings);

  const avgPriceLevel =
    avgBookingValue > 0
      ? avgBookingValue / (confirmedBookings.length > 0 ? avgBookingValue : 1)
      : 1;

  return {
    daysSinceLastBooking,
    lastBookingDate: lastBooking.createdAt,
    totalBookings,
    bookingsLast90Days,
    bookingsLast365Days,
    avgBookingsPerMonth,
    totalSpending,
    avgBookingValue,
    maxBookingValue,
    avgLeadTimeDays,
    preferredCabinClass,
    cancellationRate,
    ancillaryPurchaseRate: 0, // Would need ancillary data
    priceSensitivityScore,
    avgPriceLevel,
  };
}

function getDefaultMetrics(): CustomerMetrics {
  return {
    daysSinceLastBooking: 999,
    lastBookingDate: null,
    totalBookings: 0,
    bookingsLast90Days: 0,
    bookingsLast365Days: 0,
    avgBookingsPerMonth: 0,
    totalSpending: 0,
    avgBookingValue: 0,
    maxBookingValue: 0,
    avgLeadTimeDays: 14,
    preferredCabinClass: "economy",
    cancellationRate: 0,
    ancillaryPurchaseRate: 0,
    priceSensitivityScore: 0.5,
    avgPriceLevel: 1,
  };
}

// ============================================================================
// RFM Analysis
// ============================================================================

function calculateRFMScores(metrics: CustomerMetrics): RFMScores {
  // Recency score (1-5, 5 = most recent)
  const recency =
    metrics.daysSinceLastBooking <= RECENCY_THRESHOLDS[0]
      ? 5
      : metrics.daysSinceLastBooking <= RECENCY_THRESHOLDS[1]
        ? 4
        : metrics.daysSinceLastBooking <= RECENCY_THRESHOLDS[2]
          ? 3
          : metrics.daysSinceLastBooking <= RECENCY_THRESHOLDS[3]
            ? 2
            : 1;

  // Frequency score (1-5, 5 = most frequent)
  const annualBookings = metrics.bookingsLast365Days;
  const frequency =
    annualBookings >= FREQUENCY_THRESHOLDS[3]
      ? 5
      : annualBookings >= FREQUENCY_THRESHOLDS[2]
        ? 4
        : annualBookings >= FREQUENCY_THRESHOLDS[1]
          ? 3
          : annualBookings >= FREQUENCY_THRESHOLDS[0]
            ? 2
            : 1;

  // Monetary score (1-5, 5 = highest spending)
  const monetary =
    metrics.totalSpending >= MONETARY_THRESHOLDS[3]
      ? 5
      : metrics.totalSpending >= MONETARY_THRESHOLDS[2]
        ? 4
        : metrics.totalSpending >= MONETARY_THRESHOLDS[1]
          ? 3
          : metrics.totalSpending >= MONETARY_THRESHOLDS[0]
            ? 2
            : 1;

  return {
    recency,
    frequency,
    monetary,
    totalScore: recency + frequency + monetary,
  };
}

// ============================================================================
// Segment Assignment
// ============================================================================

function assignSegments(
  metrics: CustomerMetrics,
  rfm: RFMScores,
  segments: SegmentRule[]
): SegmentAssignment[] {
  // If no segments defined, use default auto-segments
  if (segments.length === 0) {
    return autoAssignSegments(metrics, rfm);
  }

  const assignments: SegmentAssignment[] = [];

  for (const segment of segments) {
    const score = evaluateSegmentCriteria(segment.criteria, metrics, rfm);

    if (score > 0) {
      assignments.push({
        segmentId: segment.id,
        segmentName: segment.name,
        segmentType: segment.segmentType,
        score,
        priceMultiplier: segment.priceMultiplier,
      });
    }
  }

  return assignments.sort((a, b) => b.score - a.score);
}

function persistAssignments(
  userId: number,
  db: SegmentationDb,
  snapshot: SegmentRuleSnapshot,
  assignments: SegmentAssignment[],
  metrics: CustomerMetrics,
  rfm: RFMScores
): Promise<number[]> {
  // Auto-segments (id=0) are calculated only; retain that existing behavior.
  const durableAssignments = assignments.filter(item => item.segmentId > 0);
  const behaviorSnapshot = JSON.stringify({
    rulesDigest: snapshot.digest,
    rfm,
    totalBookings: metrics.totalBookings,
    totalSpending: metrics.totalSpending,
    priceSensitivity: metrics.priceSensitivityScore,
  });

  return db.transaction(async tx => {
    // Serialize this customer's membership replacement. Reload rules after
    // acquiring the authority so an older calculation cannot overwrite a
    // profile already persisted using newer rules. The shared definition lock
    // lasts only for this short write transaction, never the bulk pass.
    // NOWAIT: never wait on a transaction that already holds this customer's
    // row; getCustomerProfileWithRules treats that as "persist later".
    const [customer] = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, userId))
      .for("update", { noWait: true });
    if (!customer) throw new Error("Customer not found");
    const currentSnapshot = await loadSegmentRules(tx, true);
    if (currentSnapshot.digest !== snapshot.digest) {
      throw new SegmentRulesChanged(currentSnapshot);
    }

    const previous = await tx
      .select()
      .from(customerSegmentAssignments)
      .where(eq(customerSegmentAssignments.userId, userId));
    const previousActive = previous.filter(row => row.isActive);
    // Include retained inactive rows when recounting. A previous attempt may
    // have committed deactivation but failed before updating those counters.
    const affectedSegments = [
      ...new Set([
        ...previous.map(row => row.segmentId),
        ...durableAssignments.map(row => row.segmentId),
      ]),
    ];
    const unchanged =
      previousActive.length === durableAssignments.length &&
      durableAssignments.every(assignment =>
        previousActive.some(
          row =>
            row.segmentId === assignment.segmentId &&
            Number(row.score) === Number(assignment.score.toFixed(4)) &&
            row.behaviorSnapshot === behaviorSnapshot
        )
      );
    if (unchanged) return affectedSegments;

    const assignedIds = durableAssignments.map(item => item.segmentId);
    await tx
      .update(customerSegmentAssignments)
      .set({ isActive: false })
      .where(
        and(
          eq(customerSegmentAssignments.userId, userId),
          eq(customerSegmentAssignments.isActive, true),
          assignedIds.length > 0
            ? notInArray(customerSegmentAssignments.segmentId, assignedIds)
            : undefined
        )
      );

    for (const assignment of durableAssignments) {
      await tx
        .insert(customerSegmentAssignments)
        .values({
          userId,
          segmentId: assignment.segmentId,
          score: assignment.score.toString(),
          behaviorSnapshot,
          isActive: true,
        })
        .onDuplicateKeyUpdate({
          set: {
            score: assignment.score.toString(),
            behaviorSnapshot,
            assignedAt: new Date(),
            isActive: true,
          },
        });
    }

    return affectedSegments;
  });
}

async function updateMemberCounts(
  db: SegmentationDb,
  segmentIds: number[]
): Promise<void> {
  for (const segmentId of segmentIds) {
    // The count and write are one SQL statement; a delayed application-side
    // count cannot overwrite a newer count from another profile request.
    await db
      .update(customerSegments)
      .set({
        memberCount: sql<number>`(select count(*) from ${customerSegmentAssignments}
          where ${customerSegmentAssignments.segmentId} = ${customerSegments.id}
          and ${customerSegmentAssignments.isActive} = true)`,
      })
      .where(eq(customerSegments.id, segmentId));
  }
}

/**
 * Auto-assign segments based on RFM scores when no segments are defined
 */
function autoAssignSegments(
  metrics: CustomerMetrics,
  rfm: RFMScores
): SegmentAssignment[] {
  const assignments: SegmentAssignment[] = [];

  // Premium travelers (high RFM)
  if (rfm.totalScore >= 12) {
    assignments.push({
      segmentId: 0,
      segmentName: "Premium Traveler",
      segmentType: "premium",
      score: rfm.totalScore / 15,
      priceMultiplier: 1.0, // No discount needed, they value service
    });
  }

  // Frequent flyers (high frequency)
  if (rfm.frequency >= 4) {
    assignments.push({
      segmentId: 0,
      segmentName: "Frequent Flyer",
      segmentType: "frequency",
      score: rfm.frequency / 5,
      priceMultiplier: 0.95, // Small loyalty discount
    });
  }

  // Price-sensitive (low monetary, high frequency)
  if (metrics.priceSensitivityScore > 0.7) {
    assignments.push({
      segmentId: 0,
      segmentName: "Price Sensitive",
      segmentType: "price_sensitive",
      score: metrics.priceSensitivityScore,
      priceMultiplier: 0.92, // Bigger discount to retain
    });
  }

  // High-value (high monetary)
  if (rfm.monetary >= 4) {
    assignments.push({
      segmentId: 0,
      segmentName: "High Value",
      segmentType: "value",
      score: rfm.monetary / 5,
      priceMultiplier: 0.97, // Slight discount
    });
  }

  // Business traveler (short lead time, high value)
  if (metrics.avgLeadTimeDays < 7 && metrics.avgBookingValue > 200000) {
    assignments.push({
      segmentId: 0,
      segmentName: "Business Traveler",
      segmentType: "corporate",
      score: 0.8,
      priceMultiplier: 1.05, // Willing to pay more
    });
  }

  // Lapsed customer (low recency)
  if (rfm.recency <= 2 && rfm.frequency >= 3) {
    assignments.push({
      segmentId: 0,
      segmentName: "Lapsed Customer",
      segmentType: "behavior",
      score: 0.6,
      priceMultiplier: 0.88, // Win-back discount
    });
  }

  return assignments;
}

function evaluateSegmentCriteria(
  criteria: Record<string, unknown>,
  metrics: CustomerMetrics,
  rfm: RFMScores
): number {
  let matchScore = 0;
  let totalCriteria = 0;

  // RFM thresholds
  if (criteria.minRfmScore !== undefined) {
    totalCriteria++;
    if (rfm.totalScore >= (criteria.minRfmScore as number)) matchScore++;
  }
  if (criteria.maxRfmScore !== undefined) {
    totalCriteria++;
    if (rfm.totalScore <= (criteria.maxRfmScore as number)) matchScore++;
  }

  // Frequency
  if (criteria.minBookings !== undefined) {
    totalCriteria++;
    if (metrics.totalBookings >= (criteria.minBookings as number)) matchScore++;
  }

  // Spending
  if (criteria.minSpending !== undefined) {
    totalCriteria++;
    if (metrics.totalSpending >= (criteria.minSpending as number)) matchScore++;
  }

  // Recency
  if (criteria.maxDaysSinceBooking !== undefined) {
    totalCriteria++;
    if (
      metrics.daysSinceLastBooking <= (criteria.maxDaysSinceBooking as number)
    )
      matchScore++;
  }

  // Price sensitivity
  if (criteria.minPriceSensitivity !== undefined) {
    totalCriteria++;
    if (
      metrics.priceSensitivityScore >= (criteria.minPriceSensitivity as number)
    )
      matchScore++;
  }
  if (criteria.maxPriceSensitivity !== undefined) {
    totalCriteria++;
    if (
      metrics.priceSensitivityScore <= (criteria.maxPriceSensitivity as number)
    )
      matchScore++;
  }

  // Cabin class preference
  if (criteria.preferredCabinClass !== undefined) {
    totalCriteria++;
    if (metrics.preferredCabinClass === criteria.preferredCabinClass)
      matchScore++;
  }

  // Lead time
  if (criteria.maxLeadTimeDays !== undefined) {
    totalCriteria++;
    if (metrics.avgLeadTimeDays <= (criteria.maxLeadTimeDays as number))
      matchScore++;
  }

  // Cancellation rate
  if (criteria.maxCancellationRate !== undefined) {
    totalCriteria++;
    if (metrics.cancellationRate <= (criteria.maxCancellationRate as number))
      matchScore++;
  }

  return totalCriteria > 0 ? matchScore / totalCriteria : 0;
}

// ============================================================================
// Price Sensitivity Calculation
// ============================================================================

function calculatePriceSensitivity(
  userBookings: {
    totalAmount: number | null;
    status: string | null;
    createdAt: Date;
    departureTime: Date | null;
  }[]
): number {
  if (userBookings.length < 2) return 0.5; // Unknown, assume neutral

  const confirmedBookings = userBookings.filter(
    b => b.status !== "cancelled" && b.totalAmount
  );

  if (confirmedBookings.length < 2) return 0.5;

  // Check variance in booking values (high variance = price sensitive)
  const amounts = confirmedBookings.map(b => b.totalAmount ?? 0);
  const mean = amounts.reduce((a, b) => a + b, 0) / amounts.length;
  const variance =
    amounts.reduce((sum, a) => sum + (a - mean) ** 2, 0) / amounts.length;
  const cv = mean > 0 ? Math.sqrt(variance) / mean : 0; // Coefficient of variation

  // Check lead time patterns (longer lead = more price sensitive)
  const leadTimes = confirmedBookings
    .filter(b => b.departureTime)
    .map(b => {
      const dep = b.departureTime as Date;
      return (dep.getTime() - b.createdAt.getTime()) / (1000 * 60 * 60 * 24);
    });
  const avgLeadTime =
    leadTimes.length > 0
      ? leadTimes.reduce((a, b) => a + b, 0) / leadTimes.length
      : 14;

  // Higher lead time + higher variance = more price sensitive
  const leadTimeFactor = Math.min(avgLeadTime / 60, 1); // Normalize to 0-1
  const varianceFactor = Math.min(cv, 1);

  return Math.min(1, leadTimeFactor * 0.4 + varianceFactor * 0.6);
}

// ============================================================================
// Pricing Adjustment
// ============================================================================

function calculatePricingAdjustment(
  segments: SegmentAssignment[],
  _metrics: CustomerMetrics
): number {
  if (segments.length === 0) return 1.0;

  // Weighted average of segment multipliers, weighted by score
  let totalWeight = 0;
  let weightedMultiplier = 0;

  for (const seg of segments) {
    weightedMultiplier += seg.priceMultiplier * seg.score;
    totalWeight += seg.score;
  }

  const baseMultiplier =
    totalWeight > 0 ? weightedMultiplier / totalWeight : 1.0;

  // Apply bounds: never more than 15% discount or 10% increase from segmentation
  return Math.min(1.1, Math.max(0.85, baseMultiplier));
}

// ============================================================================
// Exports
// ============================================================================

export const CustomerSegmentationService = {
  getCustomerProfile,
  getUserPricingMultiplier,
  runBulkSegmentation,
  upsertSegment,
  getSegments,
};

export default CustomerSegmentationService;
