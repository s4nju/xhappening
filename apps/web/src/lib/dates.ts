export type TimeJumpRange = 'yesterday' | 'last_week' | 'last_month';

export function getTodayEditionDate(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

export interface TimeJumpPreset {
  key: TimeJumpRange;
  label: string;
  historicalLabel: string;
  loadingLabel: string;
  historicalLoadingLabel: string;
}

export const TIME_JUMP_PRESETS: readonly TimeJumpPreset[] = [
  {
    key: 'yesterday',
    label: 'Yesterday',
    historicalLabel: 'Day before',
    loadingLabel: 'yesterday',
    historicalLoadingLabel: 'the day before',
  },
  {
    key: 'last_week',
    label: 'Last week',
    historicalLabel: '1 week earlier',
    loadingLabel: 'last week',
    historicalLoadingLabel: 'a week earlier',
  },
  {
    key: 'last_month',
    label: 'Last month',
    historicalLabel: '1 month earlier',
    loadingLabel: 'last month',
    historicalLoadingLabel: 'a month earlier',
  },
] as const;

export function isTimeJumpRange(value: string | null | undefined): value is TimeJumpRange {
  return value === 'yesterday' || value === 'last_week' || value === 'last_month';
}

export function isValidIsoDate(value: string | null | undefined): value is string {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parts = value.split('-').map(Number);
  const y = parts[0];
  const m = parts[1];
  const d = parts[2];
  if (!y || !m || !d) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() + 1 === m && dt.getUTCDate() === d;
}

function formatUtcIsoDate(dt: Date): string {
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function shiftIsoDate(isoDate: string, deltaDays: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  if (!y || !m || !d) return isoDate;
  return formatUtcIsoDate(new Date(Date.UTC(y, m - 1, d + deltaDays)));
}

export function shiftIsoMonths(isoDate: string, deltaMonths: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  if (!y || !m || !d) return isoDate;
  const targetMonthIndex = m - 1 + deltaMonths;
  const targetYear = y + Math.floor(targetMonthIndex / 12);
  const normalizedMonth = ((targetMonthIndex % 12) + 12) % 12;
  const lastDayOfTargetMonth = new Date(Date.UTC(targetYear, normalizedMonth + 1, 0)).getUTCDate();
  const clampedDay = Math.min(d, lastDayOfTargetMonth);
  return formatUtcIsoDate(new Date(Date.UTC(targetYear, normalizedMonth, clampedDay)));
}

export function diffIsoDays(a: string, b: string): number {
  const [ay, am, ad] = a.split('-').map(Number);
  const [by, bm, bd] = b.split('-').map(Number);
  if (!ay || !am || !ad || !by || !bm || !bd) return 0;
  const utcA = Date.UTC(ay, am - 1, ad);
  const utcB = Date.UTC(by, bm - 1, bd);
  return Math.round((utcA - utcB) / 86_400_000);
}

export function resolveTargetDateForRange(anchorDate: string, range: TimeJumpRange): string {
  switch (range) {
    case 'yesterday':
      return shiftIsoDate(anchorDate, -1);
    case 'last_week':
      return shiftIsoDate(anchorDate, -7);
    case 'last_month':
      return shiftIsoMonths(anchorDate, -1);
  }
}

export interface ArchiveJumpResolution {
  targetDate: string;
  matchedDate: string | null;
  isExact: boolean;
  earliestDate: string | null;
  latestEarlierDate: string | null;
}

function pickClosestToTarget(candidates: string[], targetDate: string): string | null {
  if (candidates.length === 0) return null;
  let best = candidates[0]!;
  let bestDistance = Math.abs(diffIsoDays(best, targetDate));

  for (let i = 1; i < candidates.length; i += 1) {
    const candidate = candidates[i]!;
    const dist = Math.abs(diffIsoDays(candidate, targetDate));
    if (dist < bestDistance) {
      best = candidate;
      bestDistance = dist;
    } else if (dist === bestDistance && candidate <= targetDate && best > targetDate) {
      // On a tie, prefer the date on or before the target rather than newer than target
      best = candidate;
    }
  }
  return best;
}

/**
 * Resolves the best published edition date for a relative time jump ("yesterday", "last_week", "last_month").
 * Avoids returning misleadingly recent editions when the archive does not yet extend that far back.
 */
export function pickBestArchiveDate(
  anchorDate: string,
  range: TimeJumpRange,
  publishedDates: string[],
): ArchiveJumpResolution {
  const targetDate = resolveTargetDateForRange(anchorDate, range);
  const earlier = Array.from(new Set(publishedDates.filter((d) => isValidIsoDate(d) && d < anchorDate))).sort();

  const earliestDate = earlier[0] ?? null;
  const latestEarlierDate = earlier[earlier.length - 1] ?? null;

  if (earlier.length === 0) {
    return {
      targetDate,
      matchedDate: null,
      isExact: false,
      earliestDate: null,
      latestEarlierDate: null,
    };
  }

  if (earlier.includes(targetDate)) {
    return {
      targetDate,
      matchedDate: targetDate,
      isExact: true,
      earliestDate,
      latestEarlierDate,
    };
  }

  if (range === 'yesterday') {
    return {
      targetDate,
      matchedDate: null,
      isExact: false,
      earliestDate,
      latestEarlierDate,
    };
  }

  if (range === 'last_week') {
    const minWindow = shiftIsoDate(anchorDate, -13);
    const maxWindow = shiftIsoDate(anchorDate, -5);
    const inWindow = earlier.filter((d) => d >= minWindow && d <= maxWindow);
    const windowMatch = pickClosestToTarget(inWindow, targetDate);
    if (windowMatch) {
      return {
        targetDate,
        matchedDate: windowMatch,
        isExact: false,
        earliestDate,
        latestEarlierDate,
      };
    }

    // Fallback: most recent published edition strictly on or before targetDate
    const onOrBeforeTarget = earlier.filter((d) => d <= targetDate);
    const olderMatch = onOrBeforeTarget[onOrBeforeTarget.length - 1] ?? null;
    return {
      targetDate,
      matchedDate: olderMatch,
      isExact: false,
      earliestDate,
      latestEarlierDate,
    };
  }

  // range === 'last_month'
  const minWindow = shiftIsoDate(targetDate, -14);
  const maxWindowCandidate = shiftIsoDate(targetDate, 14);
  const minAgeBoundary = shiftIsoDate(anchorDate, -20);
  const maxWindow = maxWindowCandidate < minAgeBoundary ? maxWindowCandidate : minAgeBoundary;

  const inWindow = earlier.filter((d) => d >= minWindow && d <= maxWindow);
  const windowMatch = pickClosestToTarget(inWindow, targetDate);
  if (windowMatch) {
    return {
      targetDate,
      matchedDate: windowMatch,
      isExact: false,
      earliestDate,
      latestEarlierDate,
    };
  }

  const onOrBeforeTarget = earlier.filter((d) => d <= targetDate);
  const olderMatch = onOrBeforeTarget[onOrBeforeTarget.length - 1] ?? null;
  return {
    targetDate,
    matchedDate: olderMatch,
    isExact: false,
    earliestDate,
    latestEarlierDate,
  };
}
