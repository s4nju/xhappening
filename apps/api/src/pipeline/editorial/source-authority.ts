import type { SourceAuthorityTier } from './types.js';

const TIER_1_DOMAINS = new Set<string>([
  'apnews.com',
  'reuters.com',
  'bbc.com',
  'bbc.co.uk',
  'npr.org',
  'espn.com',
  'bloomberg.com',
  'wsj.com',
  'nytimes.com',
  'ft.com',
  'washingtonpost.com',
  'sec.gov',
  'justice.gov',
  'supremecourt.gov',
  'whitehouse.gov',
  'congress.gov',
  'federalreserve.gov',
  'who.int',
  'nasa.gov',
  'openai.com',
  'anthropic.com',
  'blog.google',
  'about.fb.com',
  'newsroom.apple.com',
  'blogs.microsoft.com',
  'aboutamazon.com',
]);

const TIER_2_DOMAINS = new Set<string>([
  'theverge.com',
  'arstechnica.com',
  '404media.co',
  'techcrunch.com',
  'variety.com',
  'hollywoodreporter.com',
  'deadline.com',
  'theathletic.com',
  'axios.com',
  'cnbc.com',
  'engadget.com',
  'polygon.com',
  'ign.com',
  'coindesk.com',
  'theguardian.com',
  'cnn.com',
  'nbcnews.com',
  'abcnews.go.com',
  'cbsnews.com',
  'politico.com',
  'thehill.com',
  'forbes.com',
  'wired.com',
  'fastcompany.com',
  'semafor.com',
  'puck.news',
  'billboard.com',
  'rollingstone.com',
  'pitchfork.com',
  'si.com',
]);

export function normalizeDomain(rawUrlOrDomain: string): string {
  try {
    const host = rawUrlOrDomain.includes('://')
      ? new URL(rawUrlOrDomain).hostname
      : rawUrlOrDomain;
    return host.toLowerCase().replace(/^www\./, '').trim();
  } catch {
    return rawUrlOrDomain.toLowerCase().replace(/^www\./, '').trim();
  }
}

export function getSourceAuthorityTier(rawUrlOrDomain: string): SourceAuthorityTier {
  const domain = normalizeDomain(rawUrlOrDomain);
  if (!domain) return 3;

  if (domain.endsWith('.gov') || domain.endsWith('.edu') || domain.endsWith('.mil')) {
    return 1;
  }

  for (const t1 of TIER_1_DOMAINS) {
    if (domain === t1 || domain.endsWith(`.${t1}`)) return 1;
  }

  for (const t2 of TIER_2_DOMAINS) {
    if (domain === t2 || domain.endsWith(`.${t2}`)) return 2;
  }

  return 3;
}
