export const CATEGORIES = [
  { slug: 'news_politics', label: 'News & Politics', shortLabel: 'News' },
  { slug: 'pop_culture', label: 'Pop Culture', shortLabel: 'Pop Culture' },
  { slug: 'tech_ai', label: 'Tech & AI', shortLabel: 'Tech & AI' },
  { slug: 'creators_drama', label: 'Creators & Drama', shortLabel: 'Creators' },
  { slug: 'sports', label: 'Sports', shortLabel: 'Sports' },
  { slug: 'business_crypto', label: 'Business & Crypto', shortLabel: 'Business' },
  { slug: 'memes_viral', label: 'Memes & Viral', shortLabel: 'Memes' },
] as const;

export type CategorySlug = (typeof CATEGORIES)[number]['slug'];

export const CATEGORY_MAP: Record<string, { label: string; shortLabel: string }> =
  Object.fromEntries(CATEGORIES.map((c) => [c.slug, { label: c.label, shortLabel: c.shortLabel }]));

export const HEAT_META: Record<
  string,
  { label: string; badgeClass: string; showOnFeed: boolean }
> = {
  all_timer: {
    label: 'Biggest story',
    badgeClass: 'tone-hot',
    showOnFeed: true,
  },
  blowing_up: {
    label: 'Blowing up',
    badgeClass: 'tone-hot',
    showOnFeed: true,
  },
  trending: {
    label: 'Trending',
    badgeClass: 'tone-warn',
    showOnFeed: false,
  },
  simmering: {
    label: 'Simmering',
    badgeClass: 'tone-neutral',
    showOnFeed: false,
  },
};

export const VERIFICATION_META: Record<
  string,
  { label: string; badgeClass: string; showOnFeed: boolean }
> = {
  confirmed_news: {
    label: 'Confirmed',
    badgeClass: 'tone-verified',
    showOnFeed: false,
  },
  viral_discourse: {
    label: 'Viral topic',
    badgeClass: 'tone-neutral',
    showOnFeed: false,
  },
  unverified_rumor: {
    label: 'Unverified',
    badgeClass: 'tone-warn',
    showOnFeed: true,
  },
  debunked: {
    label: 'Debunked',
    badgeClass: 'tone-danger',
    showOnFeed: true,
  },
};

export const ENTITY_TYPE_LABELS: Record<string, string> = {
  person: 'Person',
  brand: 'Brand',
  group: 'Group',
  meme: 'Meme',
};

const AVATAR_TONES = [
  'bg-sky-500/15 text-sky-700 dark:text-sky-300',
  'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
  'bg-amber-500/15 text-amber-700 dark:text-amber-300',
  'bg-rose-500/15 text-rose-700 dark:text-rose-300',
  'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300',
  'bg-teal-500/15 text-teal-700 dark:text-teal-300',
];

export function getAvatarTone(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) | 0;
  }
  return AVATAR_TONES[Math.abs(hash) % AVATAR_TONES.length]!;
}

export function getInitials(name: string): string {
  const clean = name.replace(/^@/, '').trim();
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0]![0] ?? ''}${parts[1]![0] ?? ''}`.toUpperCase();
  }
  return clean.slice(0, 2).toUpperCase() || 'X';
}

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
    day: 'numeric',
    year: 'numeric',
  }).format(dt);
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
    day: 'numeric',
  }).format(dt);
}

export function formatRelativeSweep(isoTimestamp: string | null | undefined): string {
  if (!isoTimestamp) return 'Recently';
  const diffMs = Date.now() - new Date(isoTimestamp).getTime();
  if (!Number.isFinite(diffMs) || diffMs < 0) return 'Just now';
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return 'Just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

export function formatTimeET(isoTimestamp: string | null | undefined): string {
  if (!isoTimestamp) return '';
  const dt = new Date(isoTimestamp);
  if (Number.isNaN(dt.getTime())) return '';
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(dt);
}

export function formatCompactNumber(n: number | undefined): string {
  if (n === undefined || n === null) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
  return String(n);
}

export interface TweetToken {
  type: 'text' | 'mention' | 'hashtag';
  value: string;
}

export function tokenizeTweetText(content: string): TweetToken[] {
  const regex = /(@[a-zA-Z0-9_]{1,30}|#[a-zA-Z0-9_]{1,50})/g;
  const tokens: TweetToken[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(content)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ type: 'text', value: content.slice(lastIndex, match.index) });
    }
    const value = match[0];
    tokens.push({ type: value.startsWith('@') ? 'mention' : 'hashtag', value });
    lastIndex = regex.lastIndex;
  }
  if (lastIndex < content.length) {
    tokens.push({ type: 'text', value: content.slice(lastIndex) });
  }
  return tokens;
}
