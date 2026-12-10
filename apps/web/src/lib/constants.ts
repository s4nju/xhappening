export const CATEGORIES = [
  { slug: 'news_politics', urlSlug: 'news-politics', label: 'News & Politics', shortLabel: 'News' },
  { slug: 'pop_culture', urlSlug: 'pop-culture', label: 'Pop Culture', shortLabel: 'Pop Culture' },
  { slug: 'tech_ai', urlSlug: 'tech-ai', label: 'Tech & AI', shortLabel: 'Tech & AI' },
  { slug: 'creators_drama', urlSlug: 'creators-drama', label: 'Creators & Media', shortLabel: 'Creators' },
  { slug: 'sports', urlSlug: 'sports', label: 'Sports', shortLabel: 'Sports' },
  { slug: 'business_crypto', urlSlug: 'business-crypto', label: 'Business & Crypto', shortLabel: 'Business' },
  { slug: 'memes_viral', urlSlug: 'memes-viral', label: 'Internet Culture', shortLabel: 'Culture' },
] as const;

export type CategorySlug = (typeof CATEGORIES)[number]['slug'];

export function getCategorySlug(value: string | null | undefined): CategorySlug | undefined {
  if (!value) return undefined;
  return CATEGORIES.find((category) => category.slug === value || category.urlSlug === value)?.slug;
}

export function getCategoryUrlSlug(value: string): string {
  return CATEGORIES.find((category) => category.slug === value || category.urlSlug === value)?.urlSlug ?? value.replace(/_/g, '-');
}

export function getEditionHref(date?: string | null, category?: CategorySlug | null): string {
  if (category) return `/category/${getCategoryUrlSlug(category)}${date ? `?date=${date}` : ''}`;
  return date ? `/day/${date}` : '/';
}

export const CATEGORY_MAP: Record<string, { label: string; shortLabel: string }> =
  Object.fromEntries(CATEGORIES.map((c) => [c.slug, { label: c.label, shortLabel: c.shortLabel }]));

export const ENTITY_TYPE_LABELS: Record<string, string> = {
  person: 'Person',
  brand: 'Brand',
  group: 'Group',
  meme: 'Meme',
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
