const DAY_MS = 86_400_000;
export const BACKFILL_LOOKBACK_DAYS = 89;

/** A window over provider dates, not the event date inferred by classification. */
export type ReplayWindow = Readonly<{ startMs: number; endExclusiveMs: number }>;

const dateAtMidnightUtc = (value: string) => {
  const ms = Date.parse(`${value}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(ms)
    || new Date(ms).toISOString().slice(0, 10) !== value) {
    throw new Error(`Invalid UTC date "${value}"; expected YYYY-MM-DD.`);
  }
  return ms;
};

export const parseReplayWindow = (from?: string, through?: string, now = Date.now()): ReplayWindow | undefined => {
  if (from === undefined && through === undefined) return undefined;
  if (from === undefined || through === undefined) throw new Error('Supply both --from and --through (inclusive UTC dates).');
  const startMs = dateAtMidnightUtc(from);
  const endExclusiveMs = dateAtMidnightUtc(through) + DAY_MS;
  if (startMs >= endExclusiveMs) throw new Error('--from must be on or before --through.');
  if (endExclusiveMs > now) throw new Error('Replay requires completed UTC days.');
  if (startMs < now - BACKFILL_LOOKBACK_DAYS * DAY_MS) {
    throw new Error(`Replay start must be within the last ${BACKFILL_LOOKBACK_DAYS} days.`);
  }
  return { startMs, endExclusiveMs };
};
