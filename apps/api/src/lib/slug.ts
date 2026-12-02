export const CATEGORIES = [
  'news_politics',
  'pop_culture',
  'tech_ai',
  'creators_drama',
  'sports',
  'business_crypto',
  'memes_viral',
] as const;

export type Category = (typeof CATEGORIES)[number];

export const CATEGORY_LABELS: Record<Category, string> = {
  news_politics: 'News & Politics',
  pop_culture: 'Pop Culture',
  tech_ai: 'Tech & AI',
  creators_drama: 'Creators & Media',
  sports: 'Sports',
  business_crypto: 'Business & Crypto',
  memes_viral: 'Internet Culture',
};

export const HEAT_TIERS = ['simmering', 'trending', 'blowing_up', 'all_timer'] as const;
export type HeatTier = (typeof HEAT_TIERS)[number];

export const HEAT_TIER_RANK: Record<HeatTier, number> = {
  all_timer: 4,
  blowing_up: 3,
  trending: 2,
  simmering: 1,
};

export const HEAT_TIER_LABELS: Record<HeatTier, string> = {
  all_timer: 'ALL-TIMER',
  blowing_up: 'BLOWING UP',
  trending: 'TRENDING',
  simmering: 'SIMMERING',
};

export const VERIFICATION_STATUSES = [
  'confirmed_news',
  'viral_discourse',
  'unverified_rumor',
  'debunked',
] as const;
export type VerificationStatus = (typeof VERIFICATION_STATUSES)[number];

export const VERIFICATION_LABELS: Record<VerificationStatus, string> = {
  confirmed_news: 'CONFIRMED NEWS',
  viral_discourse: 'VIRAL DISCOURSE',
  unverified_rumor: 'UNVERIFIED RUMOR',
  debunked: 'DEBUNKED',
};

export function toSlug(input: string, maxLength = 72): string {
  const cleaned = input
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
  return cleaned.slice(0, maxLength).replace(/-+$/g, '') || 'item';
}

export function normalizeHandle(handle?: string | null): string | null {
  if (!handle) return null;
  const trimmed = handle.trim().replace(/^@+/, '');
  return trimmed ? `@${trimmed}` : null;
}
