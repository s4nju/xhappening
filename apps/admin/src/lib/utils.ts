import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export const CATEGORIES = [
  { value: 'news_politics', label: 'News & Politics' },
  { value: 'pop_culture', label: 'Pop Culture' },
  { value: 'tech_ai', label: 'Tech & AI' },
  { value: 'creators_drama', label: 'Creators & Media' },
  { value: 'sports', label: 'Sports' },
  { value: 'business_crypto', label: 'Business & Crypto' },
  { value: 'memes_viral', label: 'Internet Culture' },
] as const;

export const ENTITY_TYPES = [
  { value: 'person', label: 'Person' },
  { value: 'brand', label: 'Brand' },
  { value: 'group', label: 'Group' },
  { value: 'meme', label: 'Meme' },
] as const;

export function todayET(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

export function formatShortTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(dt);
}
