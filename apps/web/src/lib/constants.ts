export const CATEGORIES = [
  { slug: 'news_politics', label: 'News & Politics', shortLabel: 'NEWS & POLITICS' },
  { slug: 'pop_culture', label: 'Pop Culture', shortLabel: 'POP CULTURE' },
  { slug: 'tech_ai', label: 'Tech & AI', shortLabel: 'TECH & AI' },
  { slug: 'creators_drama', label: 'Creators & Drama', shortLabel: 'CREATORS' },
  { slug: 'sports', label: 'Sports', shortLabel: 'SPORTS' },
  { slug: 'business_crypto', label: 'Business & Crypto', shortLabel: 'BIZ & CRYPTO' },
  { slug: 'memes_viral', label: 'Memes & Viral', shortLabel: 'MEMES' },
] as const;

export type CategorySlug = (typeof CATEGORIES)[number]['slug'];

export const CATEGORY_MAP: Record<string, { label: string; shortLabel: string }> =
  Object.fromEntries(CATEGORIES.map((c) => [c.slug, { label: c.label, shortLabel: c.shortLabel }]));

export const HEAT_META: Record<
  string,
  { label: string; badgeClass: string; dotClass: string }
> = {
  all_timer: {
    label: 'ALL-TIMER',
    badgeClass: 'bg-[#D9FF00] text-[#0A0A0B] border border-[#D9FF00]',
    dotClass: 'bg-[#D9FF00]',
  },
  blowing_up: {
    label: 'BLOWING UP',
    badgeClass: 'bg-[#FF3B1D] text-white border border-[#FF3B1D]',
    dotClass: 'bg-[#FF3B1D]',
  },
  trending: {
    label: 'TRENDING',
    badgeClass: 'bg-[#1A1A1F] text-[#F59E0B] border border-[#F59E0B]/60',
    dotClass: 'bg-[#F59E0B]',
  },
  simmering: {
    label: 'SIMMERING',
    badgeClass: 'bg-[#1A1A1F] text-[#9CA3AF] border border-[#26262C]',
    dotClass: 'bg-[#9CA3AF]',
  },
};

export const VERIFICATION_META: Record<string, { label: string; badgeClass: string }> = {
  confirmed_news: {
    label: 'CONFIRMED NEWS',
    badgeClass: 'bg-[#10B981]/10 text-[#10B981] border border-[#10B981]/50',
  },
  viral_discourse: {
    label: 'VIRAL DISCOURSE',
    badgeClass: 'bg-[#1A1A1F] text-[#E4E4E7] border border-[#26262C]',
  },
  unverified_rumor: {
    label: 'UNVERIFIED RUMOR',
    badgeClass: 'bg-[#F59E0B]/10 text-[#F59E0B] border border-[#F59E0B]/50',
  },
  debunked: {
    label: 'DEBUNKED',
    badgeClass: 'bg-[#EF4444]/15 text-[#EF4444] border border-[#EF4444]/60',
  },
};

export const ENTITY_TYPE_LABELS: Record<string, string> = {
  person: 'PERSON',
  brand: 'BRAND',
  group: 'GROUP',
  meme: 'MEME',
};

export function formatDisplayDate(isoDate: string): string {
  const parts = isoDate.split('-').map(Number);
  const y = parts[0];
  const m = parts[1];
  const d = parts[2];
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

export function formatShortDate(isoDate: string): string {
  const parts = isoDate.split('-').map(Number);
  const y = parts[0];
  const m = parts[1];
  const d = parts[2];
  if (!y || !m || !d) return isoDate;
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    month: 'short',
    day: '2-digit',
  })
    .format(dt)
    .toUpperCase();
}

export function formatRelativeSweep(isoTimestamp: string | null | undefined): string {
  if (!isoTimestamp) return 'STANDBY';
  const diffMs = Date.now() - new Date(isoTimestamp).getTime();
  if (!Number.isFinite(diffMs) || diffMs < 0) return 'JUST NOW';
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return 'JUST NOW';
  if (mins < 60) return `${mins}M AGO`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}H AGO`;
  return `${Math.floor(hrs / 24)}D AGO`;
}

export function formatTimeET(isoTimestamp: string | null | undefined): string {
  if (!isoTimestamp) return '';
  const dt = new Date(isoTimestamp);
  if (Number.isNaN(dt.getTime())) return '';
  return (
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    }).format(dt) + ' ET'
  );
}

export function formatCompactNumber(n: number | undefined): string {
  if (n === undefined || n === null) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
  return String(n);
}
