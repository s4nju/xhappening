/**
 * US Eastern Time (America/New_York) date utilities.
 * Daily editions are strictly anchored to YYYY-MM-DD in America/New_York.
 */

const ET_TIMEZONE = 'America/New_York';

const etDateFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: ET_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function formatDateET(date: Date = new Date()): string {
  // en-CA formats deterministically as YYYY-MM-DD
  return etDateFormatter.format(date);
}

export function todayET(offsetDays = 0): string {
  const base = formatDateET(new Date());
  if (offsetDays === 0) return base;
  return shiftDate(base, offsetDays);
}

export function shiftDate(isoDate: string, deltaDays: number): string {
  const parts = isoDate.split('-').map(Number);
  const year = parts[0] ?? 2026;
  const month = parts[1] ?? 1;
  const day = parts[2] ?? 1;
  const utc = new Date(Date.UTC(year, month - 1, day + deltaDays));
  const y = utc.getUTCFullYear();
  const m = String(utc.getUTCMonth() + 1).padStart(2, '0');
  const d = String(utc.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  if (!y || !m || !d) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() + 1 === m &&
    dt.getUTCDate() === d
  );
}

export function formatDisplayDateET(isoDate: string): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  if (!y || !m || !d) return isoDate;
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    month: 'short',
    day: '2-digit',
    year: 'numeric',
  })
    .format(dt)
    .toUpperCase();
}
