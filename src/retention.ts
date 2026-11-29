/**
 * Retention.
 *
 * S3 cannot expire one object on its own schedule, so the bucket has one
 * lifecycle rule per retention tier, matched on the object tag bp-retention.
 * A requested number of days is rounded UP to the next tier, so an artifact is
 * always kept at least as long as asked. Downloads also honour the exact date
 * stored on the object, so an artifact asked for 5 days is not served on day 6
 * even though the 7-day tier has not deleted it yet.
 *
 * 90 days is GitHub's default and the most a public repository can ask for;
 * it is also our cap. Anything without a tag is removed by a catch-all rule a
 * day after the longest tier.
 */
export const RETENTION_TIERS = [1, 3, 7, 14, 30, 60, 90] as const;
export const DEFAULT_RETENTION_DAYS = 90;
export const MAX_RETENTION_DAYS = 90;
export const RETENTION_TAG = "bp-retention";

export interface Retention {
    /** What the workflow asked for, clamped to [1, 90]. */
    days: number;
    /** The lifecycle tier the object is tagged with. */
    tier: number;
    /** True when the request was above the cap and was lowered. */
    capped: boolean;
}

export function resolveRetention(raw: string): Retention {
    const trimmed = (raw || "").trim();
    if (!trimmed) {
        return { days: DEFAULT_RETENTION_DAYS, tier: DEFAULT_RETENTION_DAYS, capped: false };
    }
    const n = Number(trimmed);
    if (!Number.isInteger(n) || n < 1) {
        throw new Error(`retention-days must be a whole number from 1 to ${MAX_RETENTION_DAYS}, got ${JSON.stringify(raw)}`);
    }
    const capped = n > MAX_RETENTION_DAYS;
    const days = Math.min(n, MAX_RETENTION_DAYS);
    const tier = RETENTION_TIERS.find(t => t >= days) ?? MAX_RETENTION_DAYS;
    return { days, tier, capped };
}

export function expiresAt(createdAt: Date, days: number): Date {
    return new Date(createdAt.getTime() + days * 24 * 60 * 60 * 1000);
}
