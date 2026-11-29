import { describe, expect, it } from "vitest";
import {
  PRICE_ALERT_DAILY_CAP,
  PRICE_ALERT_QUIET_HOURS,
  PRICE_ALERT_TITLE,
  containsUrgency,
  decidePriceAlertDelivery,
  formatObservedAt,
  formatPriceAlertMessage,
  isWithinQuietHours,
  localHour,
} from "./price-alert-delivery";

const riyadh = (iso: string) => new Date(iso);

describe("price alert message contract", () => {
  const message = formatPriceAlertMessage({
    route: "Jeddah → Riyadh",
    observedPrice: 18_950,
    previousPrice: 24_900,
    targetPrice: 20_000,
    observedAt: new Date("2026-11-29T09:05:30Z"),
  });

  it("states the observed fare, its observation time and the customer's target", () => {
    expect(message).toContain("189.50 SAR observed at 2026-11-29 09:05 UTC");
    expect(message).toContain("your target 200.00 SAR");
    expect(message).toContain("previously 249.00 SAR");
    expect(message).toContain("fare at the last check");
  });

  it("names the absence of an earlier observation instead of inventing one", () => {
    const first = formatPriceAlertMessage({
      route: "Jeddah → Riyadh",
      observedPrice: 18_950,
      previousPrice: null,
      targetPrice: 20_000,
      observedAt: new Date("2026-11-29T09:05:30Z"),
    });
    expect(first).toContain("no earlier observation");
    expect(first).not.toMatch(/N\/A/);
  });

  it("never contains urgency or forecast language in the title or message", () => {
    expect(containsUrgency(PRICE_ALERT_TITLE)).toBeNull();
    expect(containsUrgency(message)).toBeNull();
  });

  it("rejects the wording the alert used to carry", () => {
    const legacy =
      "Great news! The price for Jeddah → Riyadh dropped from 249.00 SAR to 189.50 SAR, reaching your target of 200.00 SAR. Book now to lock in this price!";
    expect(containsUrgency(legacy)).not.toBeNull();
    for (const phrase of [
      "Book now",
      "lock in this price",
      "prices will rise",
      "only 2 seats left",
      "last chance",
      "hurry",
    ])
      expect(containsUrgency(phrase), phrase).not.toBeNull();
  });

  it("formats the observation time in UTC to the minute", () => {
    expect(formatObservedAt(new Date("2026-03-01T23:59:59.999Z"))).toBe(
      "2026-03-01 23:59 UTC"
    );
  });
});

describe("quiet hours", () => {
  it("evaluates the local hour in the configured time zone", () => {
    // 20:30 UTC is 23:30 in Riyadh (UTC+3, no DST).
    expect(localHour(riyadh("2026-11-29T20:30:00Z"), "Asia/Riyadh")).toBe(23);
    expect(localHour(riyadh("2026-11-29T20:30:00Z"), "UTC")).toBe(20);
  });

  it("covers a window that crosses midnight and nothing outside it", () => {
    expect(PRICE_ALERT_QUIET_HOURS).toEqual({
      startHour: 22,
      endHour: 8,
      timeZone: "Asia/Riyadh",
    });
    // 22:00 Riyadh = 19:00Z (inside, start inclusive)
    expect(isWithinQuietHours(riyadh("2026-11-29T19:00:00Z"))).toBe(true);
    // 03:00 Riyadh = 00:00Z (inside)
    expect(isWithinQuietHours(riyadh("2026-11-30T00:00:00Z"))).toBe(true);
    // 08:00 Riyadh = 05:00Z (outside, end exclusive)
    expect(isWithinQuietHours(riyadh("2026-11-30T05:00:00Z"))).toBe(false);
    // 21:59 Riyadh = 18:59Z (outside)
    expect(isWithinQuietHours(riyadh("2026-11-29T18:59:00Z"))).toBe(false);
  });

  it("supports a same-day window and treats an empty window as never quiet", () => {
    const lunch = { startHour: 12, endHour: 14, timeZone: "UTC" };
    expect(isWithinQuietHours(new Date("2026-11-29T13:00:00Z"), lunch)).toBe(
      true
    );
    expect(isWithinQuietHours(new Date("2026-11-29T14:00:00Z"), lunch)).toBe(
      false
    );
    expect(
      isWithinQuietHours(new Date("2026-11-29T13:00:00Z"), {
        startHour: 9,
        endHour: 9,
        timeZone: "UTC",
      })
    ).toBe(false);
  });
});

describe("delivery decision", () => {
  const daytime = riyadh("2026-11-29T09:00:00Z"); // 12:00 Riyadh

  it("sends below the cap outside quiet hours", () => {
    expect(decidePriceAlertDelivery({ now: daytime, sentInLast24h: 0 })).toBe(
      "send"
    );
    expect(
      decidePriceAlertDelivery({
        now: daytime,
        sentInLast24h: PRICE_ALERT_DAILY_CAP - 1,
      })
    ).toBe("send");
  });

  it("defers at the cap and reports the reason", () => {
    expect(
      decidePriceAlertDelivery({
        now: daytime,
        sentInLast24h: PRICE_ALERT_DAILY_CAP,
      })
    ).toBe("deferred_daily_cap");
  });

  it("defers inside quiet hours before considering the cap", () => {
    const night = riyadh("2026-11-29T20:30:00Z"); // 23:30 Riyadh
    expect(decidePriceAlertDelivery({ now: night, sentInLast24h: 0 })).toBe(
      "deferred_quiet_hours"
    );
  });
});
