/**
 * Price-alert delivery policy and message contract.
 *
 * Pure functions, no database. The rules are deliberately conservative:
 * a price alert states the observed fare and when it was observed, never
 * urges the customer to act, is delivered at most a few times a day and
 * never inside the quiet-hours window. Deferred alerts are not lost: the
 * per-alert notification stamp stays unset, so the next check delivers them.
 */

export interface QuietHoursWindow {
  /** Hour (0-23, local to `timeZone`) at which the window starts. */
  startHour: number;
  /** Hour (0-23, local to `timeZone`) at which the window ends (exclusive). */
  endHour: number;
  /** IANA time zone used to evaluate the local hour. */
  timeZone: string;
}

/** Maximum price-alert notifications per user in a rolling 24-hour window. */
export const PRICE_ALERT_DAILY_CAP = 3;

/** Default quiet hours: 22:00 to 08:00 Riyadh time (SAR fares, KSA market). */
export const PRICE_ALERT_QUIET_HOURS: QuietHoursWindow = {
  startHour: 22,
  endHour: 8,
  timeZone: "Asia/Riyadh",
};

export const PRICE_ALERT_TITLE = "Price alert: target reached";

/**
 * Phrases that a price alert must never contain. They create urgency or
 * imply a forecast; the alert reports an observation and nothing more.
 */
export const URGENCY_PATTERNS: readonly RegExp[] = [
  /\bbook now\b/i,
  /\bbuy now\b/i,
  /\bact now\b/i,
  /\bhurry\b/i,
  /\blast chance\b/i,
  /\blimited time\b/i,
  /\btoday only\b/i,
  /\bdon'?t miss\b/i,
  /\block in\b/i,
  /\bprices? (?:will|are going to|might|may) (?:rise|go up|increase)\b/i,
  /\bonly \d+ (?:seats?|left)\b/i,
  /\bgreat news\b/i,
  /\bselling fast\b/i,
];

export function containsUrgency(text: string): RegExp | null {
  return URGENCY_PATTERNS.find(pattern => pattern.test(text)) ?? null;
}

export function localHour(instant: Date, timeZone: string): number {
  const hour = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    hour: "2-digit",
  })
    .formatToParts(instant)
    .find(part => part.type === "hour")?.value;
  const value = Number(hour);
  if (!Number.isInteger(value) || value < 0 || value > 23)
    throw new Error("INVALID_LOCAL_HOUR");
  return value;
}

/** True when `instant` falls inside the window; supports windows that cross midnight. */
export function isWithinQuietHours(
  instant: Date,
  window: QuietHoursWindow = PRICE_ALERT_QUIET_HOURS
): boolean {
  const { startHour, endHour } = window;
  if (startHour === endHour) return false;
  const hour = localHour(instant, window.timeZone);
  return startHour < endHour
    ? hour >= startHour && hour < endHour
    : hour >= startHour || hour < endHour;
}

export type PriceAlertDeliveryDecision =
  "send" | "deferred_quiet_hours" | "deferred_daily_cap";

export function decidePriceAlertDelivery(input: {
  now: Date;
  sentInLast24h: number;
  dailyCap?: number;
  quietHours?: QuietHoursWindow;
}): PriceAlertDeliveryDecision {
  if (isWithinQuietHours(input.now, input.quietHours))
    return "deferred_quiet_hours";
  if (input.sentInLast24h >= (input.dailyCap ?? PRICE_ALERT_DAILY_CAP))
    return "deferred_daily_cap";
  return "send";
}

export function formatSar(cents: number): string {
  return `${(cents / 100).toFixed(2)} SAR`;
}

/** `2026-11-29 12:05 UTC` */
export function formatObservedAt(observedAt: Date): string {
  const iso = observedAt.toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

/**
 * Neutral alert text: route, observed fare and its observation time, the
 * customer's own target, the previous observation, and a plain statement
 * that fares change and that the decision is the customer's.
 */
export function formatPriceAlertMessage(input: {
  route: string;
  observedPrice: number;
  previousPrice: number | null;
  targetPrice: number;
  observedAt: Date;
}): string {
  const previous =
    input.previousPrice === null
      ? "no earlier observation"
      : `previously ${formatSar(input.previousPrice)}`;
  return (
    `${input.route}: ${formatSar(input.observedPrice)} observed at ${formatObservedAt(input.observedAt)} ` +
    `(your target ${formatSar(input.targetPrice)}; ${previous}). ` +
    "This is the fare at the last check; fares change, and whether to book is your decision."
  );
}
